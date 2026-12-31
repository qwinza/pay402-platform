mod config;
mod db;
mod signer;
mod tx_manager;

use std::time::Duration;

use pay402_core::SettlementEvent;
use redis::aio::ConnectionManager;
use redis::streams::{StreamReadOptions, StreamReadReply};
use redis::{AsyncCommands, Value as RedisValue};
use tracing_subscriber::EnvFilter;

use crate::config::SettlerConfig;
use crate::db::{NewSettlementEvent, SettlerDb};
use crate::signer::LocalPrivateKeySigner;
use crate::tx_manager::{TxError, TxManager};

async fn ensure_consumer_group(
    redis: &mut ConnectionManager,
    stream_key: &str,
    group: &str,
) -> Result<(), redis::RedisError> {
    let res: Result<String, redis::RedisError> = redis::cmd("XGROUP")
        .arg("CREATE")
        .arg(stream_key)
        .arg(group)
        .arg("0")
        .arg("MKSTREAM")
        .query_async(redis)
        .await;

    match res {
        Ok(_) => Ok(()),
        Err(err) if err.to_string().contains("BUSYGROUP") => Ok(()),
        Err(err) => Err(err),
    }
}

async fn ack_message(
    redis: &mut ConnectionManager,
    stream_key: &str,
    group: &str,
    message_id: &str,
) {
    let res: Result<i64, redis::RedisError> = redis.xack(stream_key, group, &[message_id]).await;
    if let Err(err) = res {
        tracing::error!(%stream_key, %group, %message_id, error = %err, "failed to XACK stream message");
    }
}

async fn push_dlq(
    redis: &mut ConnectionManager,
    dlq_stream_key: &str,
    original_id: &str,
    payload: &str,
    error_code: &str,
    error_message: &str,
) {
    let res: Result<String, redis::RedisError> = redis::cmd("XADD")
        .arg(dlq_stream_key)
        .arg("*")
        .arg("original_id")
        .arg(original_id)
        .arg("error_code")
        .arg(error_code)
        .arg("error_message")
        .arg(error_message)
        .arg("payload")
        .arg(payload)
        .query_async(redis)
        .await;

    if let Err(err) = res {
        tracing::error!(%dlq_stream_key, %original_id, error = %err, "failed to push message to DLQ stream");
    }
}

async fn process_message(
    cfg: &SettlerConfig,
    db: &SettlerDb,
    redis_cmd: &mut ConnectionManager,
    tx_manager: &TxManager<LocalPrivateKeySigner>,
    message_id: &str,
    raw_payload: &str,
) {
    let event: SettlementEvent = match serde_json::from_str(raw_payload) {
        Ok(ev) => ev,
        Err(err) => {
            tracing::error!(%message_id, error = %err, "malformed settlement event payload; routing to DLQ");
            push_dlq(
                redis_cmd,
                &cfg.dlq_stream_key,
                message_id,
                raw_payload,
                "MALFORMED_EVENT",
                &err.to_string(),
            )
            .await;
            ack_message(redis_cmd, &cfg.stream_key, &cfg.consumer_group, message_id).await;
            return;
        }
    };

    // Idempotency guard: if this ledger entry is already terminal, just XACK.
    match db.is_already_terminal(event.ledger_id).await {
        Ok(true) => {
            tracing::info!(
                %message_id,
                ledger_id = %event.ledger_id,
                "ledger entry already terminal; acknowledging duplicate delivery"
            );
            ack_message(redis_cmd, &cfg.stream_key, &cfg.consumer_group, message_id).await;
            return;
        }
        Ok(false) => {}
        Err(err) => {
            tracing::error!(
                %message_id,
                ledger_id = %event.ledger_id,
                error = %err,
                "failed checking settlement idempotency; leaving pending"
            );
            return;
        }
    }

    let max_retries = cfg.max_settle_retries;
    for retry_idx in 0..max_retries {
        let attempt_number = match db.next_attempt_number(event.ledger_id).await {
            Ok(n) => n,
            Err(err) => {
                tracing::error!(ledger_id = %event.ledger_id, error = %err, "failed reading next attempt_number");
                return;
            }
        };

        match tx_manager.settle_event(&event).await {
            Ok(receipt) => {
                let record = NewSettlementEvent {
                    ledger_id: event.ledger_id,
                    attempt_number,
                    status: "settled",
                    tx_hash: Some(receipt.tx_hash.clone()),
                    error_code: None,
                    error_message: None,
                    gas_used: Some(receipt.gas_used),
                };

                if let Err(err) = db.insert_settlement_event(&record).await {
                    tracing::error!(
                        ledger_id = %event.ledger_id,
                        tx_hash = %receipt.tx_hash,
                        error = %err,
                        "on-chain settlement succeeded but failed inserting settlement_events"
                    );
                    return;
                }

                tracing::info!(
                    %message_id,
                    ledger_id = %event.ledger_id,
                    request_id = %event.request_id,
                    tx_hash = %receipt.tx_hash,
                    gas_used = receipt.gas_used,
                    attempt_number,
                    "settlement confirmed on-chain"
                );
                ack_message(redis_cmd, &cfg.stream_key, &cfg.consumer_group, message_id).await;
                return;
            }
            Err(TxError::Permanent { code, message }) => {
                tracing::error!(
                    %message_id,
                    ledger_id = %event.ledger_id,
                    error_code = code,
                    error = %message,
                    attempt_number,
                    "permanent settlement failure; marking manual_review and routing to DLQ"
                );
                let record = NewSettlementEvent {
                    ledger_id: event.ledger_id,
                    attempt_number,
                    status: "manual_review",
                    tx_hash: None,
                    error_code: Some(code.to_owned()),
                    error_message: Some(message.clone()),
                    gas_used: None,
                };
                if let Err(err) = db.insert_settlement_event(&record).await {
                    tracing::error!(ledger_id = %event.ledger_id, error = %err, "failed inserting manual_review event");
                    return;
                }
                push_dlq(
                    redis_cmd,
                    &cfg.dlq_stream_key,
                    message_id,
                    raw_payload,
                    code,
                    &message,
                )
                .await;
                ack_message(redis_cmd, &cfg.stream_key, &cfg.consumer_group, message_id).await;
                return;
            }
            Err(TxError::Transient { code, message }) => {
                let is_final = retry_idx + 1 >= max_retries;
                let status = if is_final {
                    "manual_review"
                } else {
                    "settle_failed_retrying"
                };

                tracing::warn!(
                    %message_id,
                    ledger_id = %event.ledger_id,
                    error_code = code,
                    error = %message,
                    attempt_number,
                    is_final,
                    "transient settlement failure"
                );

                let record = NewSettlementEvent {
                    ledger_id: event.ledger_id,
                    attempt_number,
                    status,
                    tx_hash: None,
                    error_code: Some(code.to_owned()),
                    error_message: Some(message.clone()),
                    gas_used: None,
                };
                if let Err(err) = db.insert_settlement_event(&record).await {
                    tracing::error!(ledger_id = %event.ledger_id, error = %err, "failed inserting retry/manual_review event");
                    return;
                }

                if is_final {
                    push_dlq(
                        redis_cmd,
                        &cfg.dlq_stream_key,
                        message_id,
                        raw_payload,
                        code,
                        &message,
                    )
                    .await;
                    ack_message(redis_cmd, &cfg.stream_key, &cfg.consumer_group, message_id).await;
                    return;
                }

                let backoff_ms = cfg
                    .retry_base_delay_ms
                    .saturating_mul(1u64 << retry_idx.min(6));
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
            }
        }
    }
}

fn extract_payload(map: &std::collections::HashMap<String, RedisValue>) -> Option<String> {
    match map.get("payload") {
        Some(RedisValue::BulkString(bytes)) => String::from_utf8(bytes.clone()).ok(),
        Some(RedisValue::SimpleString(s)) => Some(s.clone()),
        _ => None,
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let cfg = SettlerConfig::from_env().expect("invalid settler configuration");
    let signer = LocalPrivateKeySigner::from_hex(&cfg.relayer_private_key, cfg.chain_id)
        .expect("invalid RELAYER_PRIVATE_KEY");
    let tx_manager = TxManager::new(
        &cfg.rpc_url,
        cfg.splitter_address,
        cfg.max_gas_price_gwei,
        signer,
    )
    .expect("failed to initialize TxManager");

    let db = SettlerDb::connect(&cfg.database_url)
        .await
        .expect("failed to connect settler to PostgreSQL");

    let redis_client =
        redis::Client::open(cfg.redis_url.as_str()).expect("invalid REDIS_URL for settler");
    let mut redis_read = redis::aio::ConnectionManager::new(redis_client.clone())
        .await
        .expect("failed to connect settler reader to Redis");
    let mut redis_cmd = redis::aio::ConnectionManager::new(redis_client)
        .await
        .expect("failed to connect settler command connection to Redis");

    ensure_consumer_group(&mut redis_cmd, &cfg.stream_key, &cfg.consumer_group)
        .await
        .expect("failed to ensure Redis consumer group");

    tracing::info!(
        service = "pay402-settler",
        protocol = pay402_core::PROTOCOL_VERSION,
        relayer = %tx_manager.relayer_address(),
        splitter = %cfg.splitter_address,
        chain_id = cfg.chain_id,
        stream = %cfg.stream_key,
        group = %cfg.consumer_group,
        consumer = %cfg.consumer_name,
        "starting isolated Pay402 settlement worker"
    );

    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);

    let read_opts = StreamReadOptions::default()
        .group(&cfg.consumer_group, &cfg.consumer_name)
        .count(10)
        .block(2_000);
    let stream_keys = [cfg.stream_key.as_str()];
    let stream_ids = [">"];

    loop {
        tokio::select! {
            _ = &mut shutdown => {
                tracing::info!(service = "pay402-settler", "received shutdown signal; exiting cleanly");
                break;
            }
            read_result = redis_read.xread_options::<_, _, StreamReadReply>(&stream_keys, &stream_ids, &read_opts) => {
                match read_result {
                    Ok(reply) => {
                        for stream_key in reply.keys {
                            for entry in stream_key.ids {
                                let Some(raw_payload) = extract_payload(&entry.map) else {
                                    tracing::error!(message_id = %entry.id, "stream entry missing payload field; routing to DLQ");
                                    push_dlq(
                                        &mut redis_cmd,
                                        &cfg.dlq_stream_key,
                                        &entry.id,
                                        "",
                                        "MISSING_PAYLOAD",
                                        "stream message missing payload field",
                                    )
                                    .await;
                                    ack_message(&mut redis_cmd, &cfg.stream_key, &cfg.consumer_group, &entry.id).await;
                                    continue;
                                };
                                process_message(
                                    &cfg,
                                    &db,
                                    &mut redis_cmd,
                                    &tx_manager,
                                    &entry.id,
                                    &raw_payload,
                                )
                                .await;
                            }
                        }
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "Redis XREADGROUP error; backing off briefly");
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                }
            }
        }
    }
}
