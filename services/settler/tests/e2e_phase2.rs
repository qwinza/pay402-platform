use std::env;
use std::str::FromStr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alloy::providers::ProviderBuilder;
use alloy::signers::local::PrivateKeySigner;
use alloy::signers::SignerSync;
use alloy::sol;
use alloy::transports::http::reqwest::Url;
use alloy_primitives::{Address, B256, U256};
use pay402_core::{
    decode_base64_json, encode_base64_json, receive_with_authorization_digest,
    Eip3009Authorization, Eip3009DomainConfig, PaymentProof, PaymentRequiredChallenge,
    PaymentResponseHeader, ReceiveWithAuthorization, SettlementStatus, HEADER_AGENT_POLICY_KEY,
    HEADER_PAYMENT, HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, PROTOCOL_VERSION,
};
use reqwest::Client;
use serde_json::Value;
use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;

sol! {
    #[sol(rpc)]
    interface IMockUSDC {
        function balanceOf(address account) external view returns (uint256);
    }
}

fn required_env(key: &str) -> String {
    env::var(key).unwrap_or_else(|_| panic!("missing env var for e2e_phase2: {key}"))
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs()
}

fn sign_challenge(
    signer: &PrivateKeySigner,
    challenge: &PaymentRequiredChallenge,
    now: u64,
) -> String {
    let usdc_addr = Address::from_str(&challenge.asset).expect("valid usdc address");
    let to_addr = Address::from_str(&challenge.pay_to).expect("valid splitter address");
    let nonce = B256::from_str(&challenge.nonce).expect("valid nonce");

    let domain = Eip3009DomainConfig {
        name: challenge.eip712_name.clone(),
        version: challenge.eip712_version.clone(),
        chain_id: challenge.chain_id,
        usdc_address: usdc_addr,
    };

    // MockUSDC enforces strictly `block.timestamp > validAfter` and `block.timestamp < validBefore`.
    let valid_after = now.saturating_sub(15);
    let valid_before = challenge.valid_before;

    let sol_auth = ReceiveWithAuthorization {
        from: signer.address(),
        to: to_addr,
        value: U256::from(challenge.amount_micro_usdc.as_u64()),
        validAfter: U256::from(valid_after),
        validBefore: U256::from(valid_before),
        nonce,
    };
    let digest = receive_with_authorization_digest(&domain, &sol_auth);
    let sig = signer.sign_hash_sync(&digest).expect("sign EIP-712 digest");
    let sig_hex = format!("0x{}", hex::encode(sig.as_bytes()));

    let proof = PaymentProof {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        network: challenge.network.clone(),
        authorization: Eip3009Authorization {
            from: format!("{:#x}", signer.address()),
            to: format!("{to_addr:#x}"),
            value: challenge.amount_micro_usdc,
            valid_after,
            valid_before,
            nonce: format!("{nonce:#x}"),
        },
        signature: sig_hex,
    };

    encode_base64_json(&proof).expect("encode X-PAYMENT")
}

async fn get_balance(rpc_url: &Url, usdc: Address, who: Address) -> U256 {
    let provider = ProviderBuilder::new().connect_http(rpc_url.clone());
    let contract = IMockUSDC::new(usdc, provider);
    contract
        .balanceOf(who)
        .call()
        .await
        .expect("balanceOf eth_call")
}

async fn wait_for_settled(
    pool: &sqlx::PgPool,
    ledger_id: Uuid,
    timeout: Duration,
) -> (String, String, i64) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let row: Option<(String, Option<String>, Option<i64>)> = sqlx::query_as(
            r#"
            SELECT latest_status, tx_hash, gas_used
            FROM v_payment_ledger_latest
            WHERE id = $1
            "#,
        )
        .bind(ledger_id)
        .fetch_optional(pool)
        .await
        .expect("query v_payment_ledger_latest");

        if let Some((status, tx_hash, gas_used)) = row {
            if status == "settled" {
                return (
                    status,
                    tx_hash.expect("tx_hash must be populated when settled"),
                    gas_used.expect("gas_used must be populated when settled"),
                );
            }
            if status == "manual_review" {
                panic!("settlement unexpectedly entered manual_review for ledger_id={ledger_id}");
            }
        }

        if tokio::time::Instant::now() >= deadline {
            panic!(
                "timed out waiting for settlement_events status=settled for ledger_id={ledger_id}"
            );
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

#[tokio::test]
#[ignore = "requires local infra, Anvil deployment, mock-upstream, proxy, and settler (run via `make e2e-phase2`)"]
async fn e2e_phase2_all_six_scenarios() {
    let proxy_url = required_env("E2E_PROXY_URL");
    let database_url = required_env("DATABASE_URL");
    let redis_url = required_env("REDIS_URL");
    let rpc_url_str = required_env("RPC_URL");
    let rpc_url = Url::parse(&rpc_url_str).expect("valid RPC_URL");
    let usdc_addr = Address::from_str(&required_env("USDC_CONTRACT_ADDRESS")).expect("usdc addr");
    let splitter_addr =
        Address::from_str(&required_env("SPLITTER_CONTRACT_ADDRESS")).expect("splitter addr");
    let payer_pk = required_env("E2E_PAYER_PRIVATE_KEY");
    let provider_addr =
        Address::from_str(&required_env("E2E_PROVIDER_ADDRESS")).expect("provider addr");
    let treasury_addr =
        Address::from_str(&required_env("E2E_TREASURY_ADDRESS")).expect("treasury addr");

    let signer = PrivateKeySigner::from_str(&payer_pk).expect("valid E2E_PAYER_PRIVATE_KEY");
    let payer_addr = signer.address();

    let http = Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .expect("http client");
    let pool = PgPoolOptions::new()
        .max_connections(4)
        .connect(&database_url)
        .await
        .expect("postgres connect");
    let redis_client = redis::Client::open(redis_url.as_str()).expect("redis client");
    let mut redis_conn = redis::aio::ConnectionManager::new(redis_client)
        .await
        .expect("redis connect");

    let payer_start = get_balance(&rpc_url, usdc_addr, payer_addr).await;
    let provider_start = get_balance(&rpc_url, usdc_addr, provider_addr).await;
    let treasury_start = get_balance(&rpc_url, usdc_addr, treasury_addr).await;
    let splitter_start = get_balance(&rpc_url, usdc_addr, splitter_addr).await;

    println!(
        "=== Initial Anvil Balances (micro-USDC) ===\n  payer:    {payer_start}\n  provider: {provider_start}\n  treasury: {treasury_start}\n  splitter: {splitter_start}"
    );
    assert_eq!(splitter_start, U256::ZERO, "splitter must start at zero");

    // -------------------------------------------------------------------------
    // Scenario 1: REST Happy Path + On-Chain Anvil Balance Verification
    // Scenario 3: Header Sanitization (verified on the same paid request)
    // -------------------------------------------------------------------------
    let rest_body = br#"{"query":"pay402-phase2-rest"}"#.to_vec();
    let r1_unpaid = http
        .post(format!("{proxy_url}/p/e2e-rest-paid"))
        .header("content-type", "application/json")
        .body(rest_body.clone())
        .send()
        .await
        .expect("rest unpaid request");
    assert_eq!(r1_unpaid.status().as_u16(), 402);

    let challenge_b64 = r1_unpaid
        .headers()
        .get(HEADER_PAYMENT_REQUIRED)
        .expect("missing X-PAYMENT-REQUIRED")
        .to_str()
        .expect("ascii header");
    let challenge: PaymentRequiredChallenge =
        decode_base64_json(challenge_b64).expect("decode challenge");
    assert_eq!(challenge.amount_micro_usdc.as_u64(), 1_000_000);
    assert_eq!(challenge.fee_bps, 150);

    let x_payment_rest = sign_challenge(&signer, &challenge, unix_now());
    let r1_paid = http
        .post(format!("{proxy_url}/p/e2e-rest-paid"))
        .header("content-type", "application/json")
        .header(HEADER_PAYMENT, &x_payment_rest)
        .header(HEADER_AGENT_POLICY_KEY, "pk_live_super_secret_should_strip")
        .header("authorization", "Bearer upstream_should_not_see_this")
        .body(rest_body.clone())
        .send()
        .await
        .expect("rest paid request");
    assert_eq!(r1_paid.status().as_u16(), 200);

    let resp_hdr_b64 = r1_paid
        .headers()
        .get(HEADER_PAYMENT_RESPONSE)
        .expect("missing X-PAYMENT-RESPONSE")
        .to_str()
        .expect("ascii header")
        .to_owned();
    let pay_resp: PaymentResponseHeader =
        decode_base64_json(&resp_hdr_b64).expect("decode X-PAYMENT-RESPONSE");
    assert_eq!(pay_resp.status, SettlementStatus::Queued);
    let rest_ledger_id = pay_resp.ledger_id.expect("ledgerId present");

    let upstream_json: Value = r1_paid.json().await.expect("parse mock-upstream JSON");
    // Scenario 3 assertions: sensitive headers stripped, verified headers injected
    let echoed_headers = upstream_json["headers"]
        .as_object()
        .expect("headers map from mock-upstream");
    assert!(
        !echoed_headers.contains_key("x-payment"),
        "X-PAYMENT leaked to upstream!"
    );
    assert!(
        !echoed_headers.contains_key("x-agent-policy-key"),
        "X-AGENT-POLICY-KEY leaked to upstream!"
    );
    assert!(
        !echoed_headers.contains_key("authorization"),
        "Authorization leaked to upstream!"
    );
    assert_eq!(
        echoed_headers
            .get("x-pay402-verified")
            .and_then(Value::as_str),
        Some("true")
    );
    assert_eq!(
        echoed_headers
            .get("x-pay402-payer")
            .and_then(Value::as_str)
            .map(str::to_ascii_lowercase),
        Some(format!("{payer_addr:#x}"))
    );
    assert!(echoed_headers
        .get("x-pay402-request-id")
        .and_then(Value::as_str)
        .is_some_and(|v| v.starts_with("req_")));

    let (rest_status, rest_tx_hash, rest_gas) =
        wait_for_settled(&pool, rest_ledger_id, Duration::from_secs(20)).await;
    assert_eq!(rest_status, "settled");
    assert!(rest_tx_hash.starts_with("0x") && rest_tx_hash.len() == 66);

    let payer_after_s1 = get_balance(&rpc_url, usdc_addr, payer_addr).await;
    let provider_after_s1 = get_balance(&rpc_url, usdc_addr, provider_addr).await;
    let treasury_after_s1 = get_balance(&rpc_url, usdc_addr, treasury_addr).await;
    let splitter_after_s1 = get_balance(&rpc_url, usdc_addr, splitter_addr).await;

    assert_eq!(payer_start - payer_after_s1, U256::from(1_000_000u64));
    assert_eq!(provider_after_s1 - provider_start, U256::from(985_000u64));
    assert_eq!(treasury_after_s1 - treasury_start, U256::from(15_000u64));
    assert_eq!(splitter_after_s1, U256::ZERO);
    println!(
        "[PASS] Scenario 1 (REST Happy Path): tx={rest_tx_hash} gas={rest_gas} provider+985000 treasury+15000 splitter=0"
    );
    println!(
        "[PASS] Scenario 3 (Header Sanitization): sensitive headers stripped, X-Pay402-Verified=true injected"
    );

    // -------------------------------------------------------------------------
    // Scenario 2: MCP Free (`tools/list`), Paid (`tools/call`), Batch Reject
    // -------------------------------------------------------------------------
    let mcp_list = http
        .post(format!("{proxy_url}/mcp/e2e-mcp-paid"))
        .header("content-type", "application/json")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
        .send()
        .await
        .expect("mcp tools/list");
    assert_eq!(mcp_list.status().as_u16(), 200);
    let mcp_list_json: Value = mcp_list.json().await.expect("mcp list json");
    assert!(mcp_list_json["result"]["tools"].is_array());

    let mcp_batch = http
        .post(format!("{proxy_url}/mcp/e2e-mcp-paid"))
        .header("content-type", "application/json")
        .body(r#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#)
        .send()
        .await
        .expect("mcp batch");
    assert_eq!(mcp_batch.status().as_u16(), 400);
    let mcp_batch_json: Value = mcp_batch.json().await.expect("mcp batch json");
    assert_eq!(mcp_batch_json["errorCode"], "MCP_BATCH_UNSUPPORTED");

    let mcp_call_body = br#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"weather_lookup","arguments":{"city":"Jakarta"}}}"#.to_vec();
    let mcp_unpaid = http
        .post(format!("{proxy_url}/mcp/e2e-mcp-paid"))
        .header("content-type", "application/json")
        .body(mcp_call_body.clone())
        .send()
        .await
        .expect("mcp paid unpaid");
    assert_eq!(mcp_unpaid.status().as_u16(), 402);
    let mcp_challenge: PaymentRequiredChallenge = decode_base64_json(
        mcp_unpaid
            .headers()
            .get(HEADER_PAYMENT_REQUIRED)
            .expect("missing X-PAYMENT-REQUIRED")
            .to_str()
            .unwrap(),
    )
    .expect("decode mcp challenge");
    let x_payment_mcp = sign_challenge(&signer, &mcp_challenge, unix_now());
    let mcp_paid = http
        .post(format!("{proxy_url}/mcp/e2e-mcp-paid"))
        .header("content-type", "application/json")
        .header(HEADER_PAYMENT, &x_payment_mcp)
        .body(mcp_call_body)
        .send()
        .await
        .expect("mcp paid retry");
    assert_eq!(mcp_paid.status().as_u16(), 200);
    let mcp_resp_hdr: PaymentResponseHeader = decode_base64_json(
        mcp_paid
            .headers()
            .get(HEADER_PAYMENT_RESPONSE)
            .expect("missing X-PAYMENT-RESPONSE")
            .to_str()
            .unwrap(),
    )
    .expect("decode mcp payment response");
    let mcp_ledger_id = mcp_resp_hdr.ledger_id.expect("mcp ledger_id");

    let (mcp_status, mcp_tx_hash, mcp_gas) =
        wait_for_settled(&pool, mcp_ledger_id, Duration::from_secs(20)).await;
    assert_eq!(mcp_status, "settled");
    assert!(mcp_tx_hash.starts_with("0x") && mcp_tx_hash.len() == 66);

    let payer_after_s2 = get_balance(&rpc_url, usdc_addr, payer_addr).await;
    let provider_after_s2 = get_balance(&rpc_url, usdc_addr, provider_addr).await;
    let treasury_after_s2 = get_balance(&rpc_url, usdc_addr, treasury_addr).await;
    let splitter_after_s2 = get_balance(&rpc_url, usdc_addr, splitter_addr).await;

    assert_eq!(payer_after_s1 - payer_after_s2, U256::from(1_000_000u64));
    assert_eq!(
        provider_after_s2 - provider_after_s1,
        U256::from(985_000u64)
    );
    assert_eq!(treasury_after_s2 - treasury_after_s1, U256::from(15_000u64));
    assert_eq!(splitter_after_s2, U256::ZERO);
    println!(
        "[PASS] Scenario 2 (MCP Free/Paid/Batch): tools/list=200 batch=400 tools/call tx={mcp_tx_hash} gas={mcp_gas}"
    );

    // -------------------------------------------------------------------------
    // Scenario 4: Body Tampering Detection (1-byte change -> 402 PAYMENT_INVALID_PROOF)
    // -------------------------------------------------------------------------
    let orig_body = br#"{"payload":"original"}"#.to_vec();
    let tampered_body = br#"{"payload":"origina1"}"#.to_vec();
    let t_unpaid = http
        .post(format!("{proxy_url}/p/e2e-rest-paid"))
        .header("content-type", "application/json")
        .body(orig_body)
        .send()
        .await
        .expect("tamper challenge");
    assert_eq!(t_unpaid.status().as_u16(), 402);
    let t_challenge: PaymentRequiredChallenge = decode_base64_json(
        t_unpaid
            .headers()
            .get(HEADER_PAYMENT_REQUIRED)
            .unwrap()
            .to_str()
            .unwrap(),
    )
    .expect("decode tamper challenge");
    let x_payment_tamper = sign_challenge(&signer, &t_challenge, unix_now());
    let t_retry = http
        .post(format!("{proxy_url}/p/e2e-rest-paid"))
        .header("content-type", "application/json")
        .header(HEADER_PAYMENT, &x_payment_tamper)
        .body(tampered_body)
        .send()
        .await
        .expect("tamper retry");
    assert_eq!(t_retry.status().as_u16(), 402);
    let t_json: Value = t_retry.json().await.expect("tamper json");
    assert_eq!(t_json["errorCode"], "PAYMENT_INVALID_PROOF");
    println!("[PASS] Scenario 4 (Body Tampering): 1-byte modification rejected 402 PAYMENT_INVALID_PROOF");

    // -------------------------------------------------------------------------
    // Scenario 5: Replay Protection (reuse Scenario 1 X-PAYMENT -> 409 NONCE_REPLAY_DETECTED)
    // -------------------------------------------------------------------------
    let replay_resp = http
        .post(format!("{proxy_url}/p/e2e-rest-paid"))
        .header("content-type", "application/json")
        .header(HEADER_PAYMENT, &x_payment_rest)
        .body(rest_body)
        .send()
        .await
        .expect("replay request");
    assert_eq!(replay_resp.status().as_u16(), 409);
    let replay_json: Value = replay_resp.json().await.expect("replay json");
    assert_eq!(replay_json["errorCode"], "NONCE_REPLAY_DETECTED");
    println!(
        "[PASS] Scenario 5 (Replay Protection): reused nonce rejected 409 NONCE_REPLAY_DETECTED"
    );

    // -------------------------------------------------------------------------
    // Scenario 6: Upstream 500 No-Charge Guarantee
    // -------------------------------------------------------------------------
    let payer_before_s6 = get_balance(&rpc_url, usdc_addr, payer_addr).await;
    let stream_len_before: i64 = redis::cmd("XLEN")
        .arg("stream:settlements")
        .query_async(&mut redis_conn)
        .await
        .expect("xlen before");

    let fail_body = br#"{"trigger":"500"}"#.to_vec();
    let f_unpaid = http
        .post(format!("{proxy_url}/p/e2e-rest-500"))
        .header("content-type", "application/json")
        .body(fail_body.clone())
        .send()
        .await
        .expect("fail-500 unpaid");
    assert_eq!(f_unpaid.status().as_u16(), 402);
    let f_challenge: PaymentRequiredChallenge = decode_base64_json(
        f_unpaid
            .headers()
            .get(HEADER_PAYMENT_REQUIRED)
            .unwrap()
            .to_str()
            .unwrap(),
    )
    .expect("decode fail-500 challenge");
    let x_payment_fail = sign_challenge(&signer, &f_challenge, unix_now());
    let f_paid = http
        .post(format!("{proxy_url}/p/e2e-rest-500"))
        .header("content-type", "application/json")
        .header(HEADER_PAYMENT, &x_payment_fail)
        .body(fail_body)
        .send()
        .await
        .expect("fail-500 paid");
    assert_eq!(f_paid.status().as_u16(), 502);
    let f_json: Value = f_paid.json().await.expect("fail-500 json");
    assert_eq!(f_json["errorCode"], "UPSTREAM_BAD_RESPONSE");
    let fail_request_id = Uuid::from_str(f_json["requestId"].as_str().expect("requestId"))
        .expect("valid requestId uuid");

    let (aborted_status, upstream_status, fail_ledger_id): (String, Option<i32>, Uuid) =
        sqlx::query_as(
            r#"
            SELECT status, upstream_status, id
            FROM payment_ledger
            WHERE request_id = $1
            "#,
        )
        .bind(fail_request_id)
        .fetch_one(&pool)
        .await
        .expect("aborted ledger row must exist");
    assert_eq!(aborted_status, "aborted_upstream_fail");
    assert_eq!(upstream_status, Some(500));

    let settle_event_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM settlement_events WHERE ledger_id = $1")
            .bind(fail_ledger_id)
            .fetch_one(&pool)
            .await
            .expect("count settlement_events");
    assert_eq!(settle_event_count, 0);

    tokio::time::sleep(Duration::from_secs(2)).await;

    let stream_len_after: i64 = redis::cmd("XLEN")
        .arg("stream:settlements")
        .query_async(&mut redis_conn)
        .await
        .expect("xlen after");
    assert_eq!(
        stream_len_after, stream_len_before,
        "failed upstream request must NOT enqueue settlement event"
    );

    let payer_after_s6 = get_balance(&rpc_url, usdc_addr, payer_addr).await;
    assert_eq!(
        payer_after_s6, payer_before_s6,
        "payer USDC balance must NOT decrease on upstream 500"
    );
    println!(
        "[PASS] Scenario 6 (Upstream 500 No-Charge): 502 UPSTREAM_BAD_RESPONSE, status=aborted_upstream_fail, stream_len={stream_len_after}, payer unchanged={payer_after_s6}"
    );

    println!(
        "=== Final Anvil Balances (micro-USDC) ===\n  payer:    {payer_after_s6} (delta: -{})\n  provider: {provider_after_s2} (delta: +{})\n  treasury: {treasury_after_s2} (delta: +{})\n  splitter: {splitter_after_s2}",
        payer_start - payer_after_s6,
        provider_after_s2 - provider_start,
        treasury_after_s2 - treasury_start,
    );
}
