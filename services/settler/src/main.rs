mod config;
mod db;
mod metrics;
mod signer;
mod tx_manager;

use std::sync::Arc;
use std::time::Duration;

use pay402_core::SettlementEvent;
use redis::aio::ConnectionManager;
use redis::streams::{StreamReadOptions, StreamReadReply};
use redis::{AsyncCommands, Value as RedisValue};
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

use crate::config::{SettlerConfig, SignerMode};
use crate::db::{NewSettlementEvent, SettlerDb};
use crate::metrics::{build_metrics_router, SettlerMetrics};
use crate::signer::{AwsKmsConfig, AwsKmsSigner, LocalPrivateKeySigner, RelayerSigner};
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
    tx_manager: &TxManager<RelayerSigner>,
    metrics: &SettlerMetrics,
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
            metrics.inc_dlq();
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
                metrics.inc_settled();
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
                metrics.inc_dlq();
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
                    metrics.inc_dlq();
                    ack_message(redis_cmd, &cfg.stream_key, &cfg.consumer_group, message_id).await;
                    return;
                }

                metrics.inc_retrying();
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

async fn run_healthcheck() -> i32 {
    if let Ok(explicit) = std::env::var("HEALTHCHECK_URL") {
        let url = explicit.trim();
        if !url.is_empty() {
            return probe_http_health(url).await;
        }
    }
    if let Ok(bind_raw) =
        std::env::var("SETTLER_METRICS_BIND_ADDR").or_else(|_| std::env::var("METRICS_BIND_ADDR"))
    {
        let trimmed = bind_raw.trim();
        if !trimmed.is_empty()
            && !trimmed.eq_ignore_ascii_case("disabled")
            && !trimmed.eq_ignore_ascii_case("off")
            && !trimmed.eq_ignore_ascii_case("none")
        {
            let normalized = trimmed
                .replace("0.0.0.0:", "127.0.0.1:")
                .replace("[::]:", "127.0.0.1:");
            return probe_http_health(&format!("http://{normalized}/healthz")).await;
        }
    }
    if let Ok(redis_url) = std::env::var("REDIS_URL") {
        if let Ok(client) = redis::Client::open(redis_url.as_str()) {
            if let Ok(Ok(mut conn)) = tokio::time::timeout(
                Duration::from_secs(3),
                client.get_multiplexed_async_connection(),
            )
            .await
            {
                let pong: Result<String, _> = redis::cmd("PING").query_async(&mut conn).await;
                if matches!(pong.as_deref(), Ok("PONG")) {
                    return 0;
                }
            }
        }
    }
    1
}

async fn probe_http_health(url: &str) -> i32 {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
    {
        Ok(c) => c,
        Err(_) => return 1,
    };
    match client.get(url).send().await {
        Ok(resp) if resp.status().is_success() => 0,
        _ => 1,
    }
}

#[tokio::main]
async fn main() {
    if std::env::args().any(|arg| arg == "--healthcheck") {
        std::process::exit(run_healthcheck().await);
    }

    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let cfg = SettlerConfig::from_env().expect("invalid settler configuration");
    let signer = match cfg.signer_mode {
        SignerMode::LocalDev => {
            let pk = cfg
                .relayer_private_key
                .as_deref()
                .expect("RELAYER_PRIVATE_KEY required in local_dev mode");
            RelayerSigner::Local(
                LocalPrivateKeySigner::from_hex(pk, cfg.chain_id)
                    .expect("invalid RELAYER_PRIVATE_KEY"),
            )
        }
        SignerMode::AwsKms => {
            let endpoint_url = cfg
                .aws_kms_endpoint_url
                .clone()
                .unwrap_or_else(|| format!("https://kms.{}.amazonaws.com", cfg.aws_region));
            let kms_cfg = AwsKmsConfig {
                key_id: cfg
                    .aws_kms_key_id
                    .clone()
                    .expect("AWS_KMS_KEY_ID required in aws_kms mode"),
                region: cfg.aws_region.clone(),
                endpoint_url,
                access_key_id: cfg
                    .aws_access_key_id
                    .clone()
                    .expect("AWS_ACCESS_KEY_ID required in aws_kms mode"),
                secret_access_key: cfg
                    .aws_secret_access_key
                    .clone()
                    .expect("AWS_SECRET_ACCESS_KEY required in aws_kms mode"),
                session_token: cfg.aws_session_token.clone(),
            };
            RelayerSigner::AwsKms(
                AwsKmsSigner::new(kms_cfg, cfg.chain_id)
                    .await
                    .expect("failed to initialize AWS KMS signer"),
            )
        }
    };

    let tx_manager = TxManager::new(
        &cfg.rpc_url,
        cfg.splitter_address,
        cfg.max_gas_price_gwei,
        cfg.beta_max_per_tx_micro_usdc,
        cfg.min_eth_balance_wei,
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

    let metrics = Arc::new(SettlerMetrics::new());
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let mut metrics_task = None;
    if let Some(m_addr) = cfg.metrics_bind_addr {
        let m_listener = TcpListener::bind(m_addr)
            .await
            .expect("failed to bind settler internal metrics listener");
        let m_router = build_metrics_router(metrics.clone());
        let mut m_rx = shutdown_rx.clone();
        tracing::info!(service = "pay402-settler", %m_addr, "starting internal Prometheus /metrics listener");
        metrics_task = Some(tokio::spawn(async move {
            let _ = axum::serve(m_listener, m_router)
                .with_graceful_shutdown(async move {
                    let _ = m_rx.changed().await;
                })
                .await;
        }));
    }

    tracing::info!(
        service = "pay402-settler",
        protocol = pay402_core::PROTOCOL_VERSION,
        env = ?cfg.env,
        signer_mode = ?cfg.signer_mode,
        metrics_bind_addr = ?cfg.metrics_bind_addr,
        beta_max_per_tx_micro_usdc = cfg.beta_max_per_tx_micro_usdc,
        min_eth_balance_wei = cfg.min_eth_balance_wei,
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
                let _ = shutdown_tx.send(true);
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
                                    metrics.inc_dlq();
                                    ack_message(&mut redis_cmd, &cfg.stream_key, &cfg.consumer_group, &entry.id).await;
                                    continue;
                                };
                                process_message(
                                    &cfg,
                                    &db,
                                    &mut redis_cmd,
                                    &tx_manager,
                                    &metrics,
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

    if let Some(task) = metrics_task {
        let _ = task.await;
    }
}
