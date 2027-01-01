use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alloy_primitives::{Address, B256, U256};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use pay402_core::{
    classify_mcp_payload, compute_nonce, compute_request_hash, decode_base64_json,
    encode_base64_json, verify_receive_with_authorization, ErrorCode, ErrorEnvelope,
    ExpectedAuthorization, McpParseError, McpRequestKind, MicroUsdc, PaymentProof,
    PaymentRequiredChallenge, PaymentResponseHeader, SettlementEvent, SettlementStatus,
    HEADER_AGENT_POLICY_KEY, HEADER_FIREWALL_DAILY_REMAINING, HEADER_PAYMENT,
    HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, PROTOCOL_VERSION,
};
use rand::RngCore;
use redis::aio::ConnectionManager;
use redis::{AsyncCommands, Value as RedisValue};
use serde::{Deserialize, Serialize};
use serde_json::json;
use url::Url;
use uuid::Uuid;

use crate::config::ProxyConfig;
use crate::db::{AgentPolicyRecord, NewAuditEvent, NewLedgerRow, PaidRouteRecord, ProxyDb};
use crate::firewall::{
    constant_time_eq, run_check_global_pause, run_reserve_and_check, run_reserve_beta_cap,
    run_rollback_beta_cap, run_rollback_daily_spend, sha256_policy_key, unix_now_ms, utc_date_key,
    validate_static_policy, BetaCapBlock, BetaCapReservation, FirewallBlock, FirewallReservation,
    ReserveCheckParams,
};
use crate::forwarder::{build_target_url, forward_request, ForwardError, ForwardParams};
use crate::metrics::ProxyMetrics;
use crate::rpc::ReadOnlyRpcClient;

const CHALLENGE_TTL_SECS: u64 = 60;
const NONCE_REPLAY_TTL_SECS: u64 = 300;

#[derive(Clone)]
pub struct AppState {
    pub config: ProxyConfig,
    pub db: ProxyDb,
    pub redis: ConnectionManager,
    pub rpc: ReadOnlyRpcClient,
    pub http_client: reqwest::Client,
    pub metrics: Arc<ProxyMetrics>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ChallengeRecord {
    route_id: Uuid,
    request_id: Uuid,
    request_hash: String,
    salt: String,
    amount_micro_usdc: MicroUsdc,
    fee_bps: u16,
    provider_wallet: String,
    network: String,
    expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub service: &'static str,
}

pub fn health_payload() -> HealthResponse {
    HealthResponse {
        status: "ok",
        service: "pay402-proxy",
    }
}

pub async fn healthz() -> Json<HealthResponse> {
    Json(health_payload())
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn error_response(
    status: StatusCode,
    code: ErrorCode,
    message: impl Into<String>,
    request_id: Option<Uuid>,
) -> Response {
    error_response_with_reason(status, code, message, request_id, None)
}

fn error_response_with_reason(
    status: StatusCode,
    code: ErrorCode,
    message: impl Into<String>,
    request_id: Option<Uuid>,
    reason: Option<&str>,
) -> Response {
    let body = ErrorEnvelope {
        error_code: code,
        message: message.into(),
        request_id,
        reason: reason.map(str::to_owned),
    };
    (status, Json(body)).into_response()
}

fn request_id_header_value(request_id: Uuid) -> String {
    format!("req_{request_id}")
}

fn extract_payment_header(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(HEADER_PAYMENT)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

/// Extracts `X-AGENT-POLICY-KEY` without ever logging its raw value.
fn extract_policy_key_header(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(HEADER_AGENT_POLICY_KEY)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

async fn lookup_policy_constant_time(
    db: &ProxyDb,
    raw_key: &str,
) -> Result<Option<AgentPolicyRecord>, sqlx::Error> {
    let key_hash = sha256_policy_key(raw_key);
    let found = db.find_policy_by_key_hash(&key_hash).await?;
    Ok(found.filter(|policy| {
        constant_time_eq(
            policy.policy_api_key_hash.to_ascii_lowercase().as_bytes(),
            key_hash.as_bytes(),
        )
    }))
}

#[allow(clippy::too_many_arguments)]
async fn record_firewall_block(
    db: &ProxyDb,
    route: &PaidRouteRecord,
    policy_id: Option<Uuid>,
    payer_wallet: Option<&str>,
    payee_wallet: &str,
    nonce_hex: Option<&str>,
    request_hash_hex: &str,
    amount: MicroUsdc,
    fee_amount: MicroUsdc,
    request_id: Uuid,
    reason: &str,
) {
    let metadata = json!({
        "policy_id": policy_id,
        "route_slug": route.slug,
        "reason": reason,
        "request_id": request_id,
        "payer_wallet": payer_wallet,
        "amount_micro_usdc": amount.as_u64(),
    });

    let audit = NewAuditEvent {
        account_id: Some(route.account_id),
        actor_type: "firewall",
        event_type: "firewall_blocked",
        metadata,
    };

    if let Err(err) = db.insert_audit_event(&audit).await {
        tracing::error!(%request_id, %reason, error = %err, "failed to record firewall audit event");
    }

    if let Some(nonce) = nonce_hex {
        let ledger_row = NewLedgerRow {
            id: Uuid::new_v4(),
            request_id,
            route_id: route.id,
            policy_id,
            payer_wallet: payer_wallet.unwrap_or_default().to_owned(),
            payee_wallet: payee_wallet.to_owned(),
            nonce: nonce.to_owned(),
            request_hash: request_hash_hex.to_owned(),
            network: route.network.clone(),
            amount_micro_usdc: amount,
            fee_micro_usdc: fee_amount,
            status: "blocked_firewall",
            block_reason: Some(reason.to_owned()),
            upstream_status: None,
            latency_ms: 0,
        };
        if let Err(err) = db.insert_blocked_ledger(&ledger_row).await {
            tracing::error!(%request_id, %reason, error = %err, "failed to record blocked_firewall ledger row");
        }
    }
}

async fn rollback_all_reservations(
    redis: &mut ConnectionManager,
    firewall_reservation: Option<&FirewallReservation>,
    beta_reservation: Option<&BetaCapReservation>,
    request_id: Uuid,
) {
    if let Some(res) = firewall_reservation {
        match run_rollback_daily_spend(redis, res).await {
            Ok((applied, updated_daily)) => {
                tracing::info!(
                    %request_id,
                    policy_id = %res.policy_id,
                    applied,
                    updated_daily_micro = updated_daily.as_u64(),
                    "rolled back daily firewall spend (nonce remains locked)"
                );
            }
            Err(err) => {
                tracing::error!(
                    %request_id,
                    policy_id = %res.policy_id,
                    error = %err,
                    "failed to rollback daily firewall spend"
                );
            }
        }
    }
    if let Some(res) = beta_reservation {
        match run_rollback_beta_cap(redis, res).await {
            Ok((applied, updated_global)) => {
                tracing::info!(
                    %request_id,
                    applied,
                    updated_beta_daily_micro = updated_global.as_u64(),
                    "rolled back global beta daily cap reservation"
                );
            }
            Err(err) => {
                tracing::error!(
                    %request_id,
                    error = %err,
                    "failed to rollback global beta daily cap reservation"
                );
            }
        }
    }
}

fn parse_route_pricing(route: &PaidRouteRecord) -> Result<(MicroUsdc, u16, Address), String> {
    let amount = MicroUsdc::try_from(route.price_micro_usdc)
        .map_err(|_| "route price_micro_usdc is negative".to_owned())?;
    let fee_bps = u16::try_from(route.platform_fee_bps)
        .map_err(|_| "route platform_fee_bps out of range".to_owned())?;
    let _ = amount
        .split_fee(fee_bps)
        .map_err(|e| format!("invalid route fee split: {e}"))?;
    let provider_str = route
        .payout_wallet
        .as_deref()
        .ok_or_else(|| "route account is missing payout_wallet".to_owned())?;
    let provider =
        Address::from_str(provider_str).map_err(|_| "invalid provider payout_wallet".to_owned())?;
    if provider == Address::ZERO {
        return Err("provider payout_wallet cannot be zero address".to_owned());
    }
    Ok((amount, fee_bps, provider))
}

fn challenge_redis_key(nonce_hex: &str) -> String {
    format!("challenge:{}", nonce_hex.to_ascii_lowercase())
}

fn nonce_redis_key(nonce_hex: &str) -> String {
    format!("nonce:{}", nonce_hex.to_ascii_lowercase())
}

fn latency_millis(started: Instant) -> i32 {
    i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX)
}

pub async fn rest_root_handler(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let metrics = state.metrics.clone();
    let resp = handle_rest(state, slug, None, method, uri, headers, body).await;
    metrics.record_request("rest", resp.status().as_u16());
    resp
}

pub async fn rest_subpath_handler(
    State(state): State<AppState>,
    Path((slug, rest)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let metrics = state.metrics.clone();
    let resp = handle_rest(state, slug, Some(rest), method, uri, headers, body).await;
    metrics.record_request("rest", resp.status().as_u16());
    resp
}

async fn handle_rest(
    state: AppState,
    slug: String,
    rest_path: Option<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let request_id = Uuid::new_v4();
    let route = match state.db.find_active_route(&slug, "rest").await {
        Ok(Some(r)) => r,
        Ok(None) => {
            return error_response(
                StatusCode::NOT_FOUND,
                ErrorCode::RouteNotFound,
                "active REST route not found",
                Some(request_id),
            );
        }
        Err(err) => {
            tracing::error!(%request_id, error = %err, "database lookup failed for REST route");
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "route registry unavailable",
                Some(request_id),
            );
        }
    };

    let target_url = match build_target_url(
        &route.upstream_url,
        rest_path.as_deref(),
        uri.query(),
        state.config.allow_local_upstream,
    ) {
        Ok(url) => url,
        Err(ForwardError::SsrfBlocked(err)) => {
            tracing::warn!(%request_id, error = %err, "SSRF guard blocked REST upstream URL");
            return error_response(
                StatusCode::FORBIDDEN,
                ErrorCode::UpstreamBlockedSsrf,
                "upstream target blocked by SSRF policy",
                Some(request_id),
            );
        }
        Err(err) => {
            tracing::warn!(%request_id, error = %err, "invalid upstream URL configuration");
            return error_response(
                StatusCode::BAD_GATEWAY,
                ErrorCode::UpstreamBadResponse,
                "invalid upstream target URL",
                Some(request_id),
            );
        }
    };

    let path_for_hash = uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or_else(|| uri.path());

    process_paid_request(
        state,
        route,
        target_url,
        method,
        path_for_hash,
        None,
        headers,
        body,
        request_id,
    )
    .await
}

pub async fn mcp_handler(
    State(state): State<AppState>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let metrics = state.metrics.clone();
    let resp = handle_mcp(state, slug, method, uri, headers, body).await;
    metrics.record_request("mcp", resp.status().as_u16());
    resp
}

async fn handle_mcp(
    state: AppState,
    slug: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let request_id = Uuid::new_v4();

    let classification = match classify_mcp_payload(&body) {
        Ok(kind) => kind,
        Err(McpParseError::BatchUnsupported) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                ErrorCode::McpBatchUnsupported,
                "JSON-RPC batch arrays are not supported",
                Some(request_id),
            );
        }
        Err(err) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                ErrorCode::McpInvalidRequest,
                err.to_string(),
                Some(request_id),
            );
        }
    };

    let route = match state.db.find_active_route(&slug, "mcp").await {
        Ok(Some(r)) => r,
        Ok(None) => {
            return error_response(
                StatusCode::NOT_FOUND,
                ErrorCode::RouteNotFound,
                "active MCP route not found",
                Some(request_id),
            );
        }
        Err(err) => {
            tracing::error!(%request_id, error = %err, "database lookup failed for MCP route");
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "route registry unavailable",
                Some(request_id),
            );
        }
    };

    let target_url = match build_target_url(
        &route.upstream_url,
        None,
        uri.query(),
        state.config.allow_local_upstream,
    ) {
        Ok(url) => url,
        Err(ForwardError::SsrfBlocked(err)) => {
            tracing::warn!(%request_id, error = %err, "SSRF guard blocked MCP upstream URL");
            return error_response(
                StatusCode::FORBIDDEN,
                ErrorCode::UpstreamBlockedSsrf,
                "upstream target blocked by SSRF policy",
                Some(request_id),
            );
        }
        Err(err) => {
            tracing::warn!(%request_id, error = %err, "invalid MCP upstream URL configuration");
            return error_response(
                StatusCode::BAD_GATEWAY,
                ErrorCode::UpstreamBadResponse,
                "invalid upstream target URL",
                Some(request_id),
            );
        }
    };

    match classification {
        McpRequestKind::FreeMethod(mcp_method) => {
            tracing::debug!(%request_id, slug = %route.slug, method = %mcp_method, "forwarding free MCP method");
            let req_id_hdr = request_id_header_value(request_id);
            match forward_request(ForwardParams {
                http_client: &state.http_client,
                target_url: &target_url,
                method: &method,
                incoming_headers: &headers,
                body,
                request_id_header: &req_id_hdr,
                verified_payer: None,
                allow_local_upstream: state.config.allow_local_upstream,
                request_timeout: Duration::from_secs(state.config.upstream_timeout_secs),
            })
            .await
            {
                Ok(upstream) => {
                    let mut resp = (upstream.status, upstream.body).into_response();
                    *resp.headers_mut() = upstream.headers;
                    resp
                }
                Err(ForwardError::SsrfBlocked(_)) => error_response(
                    StatusCode::FORBIDDEN,
                    ErrorCode::UpstreamBlockedSsrf,
                    "upstream target blocked by SSRF policy",
                    Some(request_id),
                ),
                Err(ForwardError::Timeout) => error_response(
                    StatusCode::GATEWAY_TIMEOUT,
                    ErrorCode::UpstreamTimeout,
                    "upstream request timed out",
                    Some(request_id),
                ),
                Err(_) => error_response(
                    StatusCode::BAD_GATEWAY,
                    ErrorCode::UpstreamBadResponse,
                    "upstream request failed",
                    Some(request_id),
                ),
            }
        }
        McpRequestKind::PaidToolCall { tool_name } => {
            if let Some(expected_tool) = route.mcp_tool_name.as_deref() {
                if !expected_tool.is_empty() && expected_tool != tool_name {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        ErrorCode::RouteNotFound,
                        format!("paid MCP route does not match tool '{tool_name}'"),
                        Some(request_id),
                    );
                }
            }

            let path_for_hash = uri
                .path_and_query()
                .map(|pq| pq.as_str())
                .unwrap_or_else(|| uri.path());

            process_paid_request(
                state,
                route,
                target_url,
                method,
                path_for_hash,
                Some(tool_name),
                headers,
                body,
                request_id,
            )
            .await
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn process_paid_request(
    mut state: AppState,
    route: PaidRouteRecord,
    target_url: Url,
    method: Method,
    path_for_hash: &str,
    mcp_tool: Option<String>,
    headers: HeaderMap,
    body: Bytes,
    request_id: Uuid,
) -> Response {
    let (amount, fee_bps, provider) = match parse_route_pricing(&route) {
        Ok(parsed) => parsed,
        Err(reason) => {
            tracing::error!(%request_id, slug = %route.slug, %reason, "invalid route pricing config");
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::InternalError,
                "route pricing configuration is invalid",
                Some(request_id),
            );
        }
    };

    let (_provider_amount, fee_amount) = match amount.split_fee(fee_bps) {
        Ok(split) => split,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::InternalError,
                "fee calculation failed",
                Some(request_id),
            );
        }
    };

    let current_request_hash =
        compute_request_hash(method.as_str(), path_for_hash, mcp_tool.as_deref(), &body);
    let current_request_hash_hex = format!("{current_request_hash:#x}");
    let payee_hex = format!("{:#x}", state.config.splitter_address);
    let raw_policy_key = extract_policy_key_header(&headers).map(str::to_owned);
    let utc_date = utc_date_key();

    // Global emergency pause check (fail-closed) before issuing challenge or verifying proof.
    match run_check_global_pause(&mut state.redis, &utc_date).await {
        Ok(Ok(())) => {}
        Ok(Err(BetaCapBlock {
            status,
            error_code,
            reason,
            message,
        })) => {
            state.metrics.record_beta_cap_block(reason);
            return error_response_with_reason(
                status,
                error_code,
                message,
                Some(request_id),
                Some(reason),
            );
        }
        Err(err) => {
            tracing::error!(%request_id, error = %err, "global pause check failed (fail closed)");
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "gateway state store unavailable",
                Some(request_id),
            );
        }
    }

    // Capped Beta per-transaction ceiling check.
    if state.config.beta_max_per_tx_micro_usdc > 0
        && amount.as_u64() > state.config.beta_max_per_tx_micro_usdc
    {
        state
            .metrics
            .record_beta_cap_block("BETA_MAX_PER_TX_EXCEEDED");
        return error_response_with_reason(
            StatusCode::FORBIDDEN,
            ErrorCode::BetaCapExceeded,
            format!(
                "request price {} exceeds capped beta per-tx limit {}",
                amount.as_u64(),
                state.config.beta_max_per_tx_micro_usdc
            ),
            Some(request_id),
            Some("BETA_MAX_PER_TX_EXCEEDED"),
        );
    }

    let Some(raw_payment_header) = extract_payment_header(&headers) else {
        if state.config.require_agent_policy && raw_policy_key.is_none() {
            state.metrics.record_firewall_block("POLICY_KEY_REQUIRED");
            record_firewall_block(
                &state.db,
                &route,
                None,
                None,
                &payee_hex,
                None,
                &current_request_hash_hex,
                amount,
                fee_amount,
                request_id,
                "POLICY_KEY_REQUIRED",
            )
            .await;
            return error_response_with_reason(
                StatusCode::FORBIDDEN,
                ErrorCode::FirewallPolicyBlocked,
                "X-AGENT-POLICY-KEY header is required",
                Some(request_id),
                Some("POLICY_KEY_REQUIRED"),
            );
        }

        if let Some(ref raw_key) = raw_policy_key {
            match lookup_policy_constant_time(&state.db, raw_key).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    state.metrics.record_firewall_block("INVALID_POLICY_KEY");
                    record_firewall_block(
                        &state.db,
                        &route,
                        None,
                        None,
                        &payee_hex,
                        None,
                        &current_request_hash_hex,
                        amount,
                        fee_amount,
                        request_id,
                        "INVALID_POLICY_KEY",
                    )
                    .await;
                    return error_response_with_reason(
                        StatusCode::FORBIDDEN,
                        ErrorCode::FirewallPolicyBlocked,
                        "invalid agent policy key",
                        Some(request_id),
                        Some("INVALID_POLICY_KEY"),
                    );
                }
                Err(err) => {
                    tracing::error!(%request_id, error = %err, "policy lookup failed (fail closed)");
                    return error_response(
                        StatusCode::SERVICE_UNAVAILABLE,
                        ErrorCode::ServiceUnavailable,
                        "policy store unavailable",
                        Some(request_id),
                    );
                }
            }
        }

        return issue_challenge(
            &mut state,
            &route,
            provider,
            amount,
            fee_amount,
            fee_bps,
            current_request_hash,
            current_request_hash_hex,
            path_for_hash,
            request_id,
        )
        .await;
    };

    // Never log raw X-PAYMENT header content.
    let proof: PaymentProof = match decode_base64_json(raw_payment_header) {
        Ok(p) => p,
        Err(_) => {
            return error_response(
                StatusCode::PAYMENT_REQUIRED,
                ErrorCode::PaymentInvalidProof,
                "invalid or oversized X-PAYMENT header",
                Some(request_id),
            );
        }
    };

    let parsed_nonce = match B256::from_str(&proof.authorization.nonce) {
        Ok(n) => n,
        Err(_) => {
            return error_response(
                StatusCode::PAYMENT_REQUIRED,
                ErrorCode::PaymentInvalidProof,
                "invalid nonce format in payment authorization",
                Some(request_id),
            );
        }
    };
    let nonce_hex = format!("{parsed_nonce:#x}");
    let nonce_key = nonce_redis_key(&nonce_hex);

    // 1. Check replay cache BEFORE challenge lookup so replaying an already-used nonce
    // always returns 409 NONCE_REPLAY_DETECTED even if the 60s challenge has expired.
    let already_seen: bool = match state.redis.exists(&nonce_key).await {
        Ok(exists) => exists,
        Err(err) => {
            tracing::error!(%request_id, error = %err, "redis replay check failed (fail closed)");
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "payment state store unavailable",
                Some(request_id),
            );
        }
    };
    if already_seen {
        if let Some(ref raw_key) = raw_policy_key {
            let policy_id = lookup_policy_constant_time(&state.db, raw_key)
                .await
                .ok()
                .flatten()
                .map(|p| p.id);
            state.metrics.record_firewall_block("NONCE_REPLAY_DETECTED");
            record_firewall_block(
                &state.db,
                &route,
                policy_id,
                Some(&proof.authorization.from),
                &payee_hex,
                Some(&nonce_hex),
                &current_request_hash_hex,
                amount,
                fee_amount,
                request_id,
                "NONCE_REPLAY_DETECTED",
            )
            .await;
        }
        return error_response_with_reason(
            StatusCode::CONFLICT,
            ErrorCode::NonceReplayDetected,
            "payment nonce has already been used",
            Some(request_id),
            Some("NONCE_REPLAY_DETECTED"),
        );
    }

    // 2. Fetch stored challenge from Redis.
    let challenge_key = challenge_redis_key(&nonce_hex);
    let stored_challenge_json: Option<String> = match state.redis.get(&challenge_key).await {
        Ok(v) => v,
        Err(err) => {
            tracing::error!(%request_id, error = %err, "redis challenge fetch failed (fail closed)");
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "payment state store unavailable",
                Some(request_id),
            );
        }
    };

    let Some(challenge_json) = stored_challenge_json else {
        return error_response(
            StatusCode::PAYMENT_REQUIRED,
            ErrorCode::PaymentInvalidProof,
            "payment challenge not found or expired",
            Some(request_id),
        );
    };

    let challenge: ChallengeRecord = match serde_json::from_str(&challenge_json) {
        Ok(c) => c,
        Err(_) => {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "stored payment challenge is corrupted",
                Some(request_id),
            );
        }
    };

    if challenge.route_id != route.id {
        return error_response(
            StatusCode::PAYMENT_REQUIRED,
            ErrorCode::PaymentInvalidProof,
            "payment challenge does not match route",
            Some(request_id),
        );
    }

    // 3. Verify request body / method / path / tool commitment matches challenge.
    if challenge.request_hash != current_request_hash_hex {
        return error_response(
            StatusCode::PAYMENT_REQUIRED,
            ErrorCode::PaymentInvalidProof,
            "request hash mismatch (body, method, or path modified after challenge)",
            Some(request_id),
        );
    }

    let salt = match B256::from_str(&challenge.salt) {
        Ok(s) => s,
        Err(_) => {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "stored challenge salt invalid",
                Some(request_id),
            );
        }
    };

    let expected_auth = ExpectedAuthorization {
        network: challenge.network.clone(),
        splitter: state.config.splitter_address,
        provider,
        amount_micro_usdc: challenge.amount_micro_usdc,
        fee_bps: challenge.fee_bps,
        request_hash: current_request_hash,
        salt,
    };

    // 4. Verify EIP-712 ReceiveWithAuthorization signature and canonical bound nonce.
    let verified = match verify_receive_with_authorization(
        &state.config.eip3009_domain(),
        &expected_auth,
        &proof,
        unix_now(),
    ) {
        Ok(v) => v,
        Err(err) => {
            tracing::warn!(%request_id, reason = %err, "EIP-3009 proof verification failed");
            return error_response(
                StatusCode::PAYMENT_REQUIRED,
                ErrorCode::PaymentInvalidProof,
                format!("invalid payment proof: {err}"),
                Some(request_id),
            );
        }
    };

    let payer_hex = format!("{:#x}", verified.from);

    // 4b. Re-verify per-tx beta cap & atomically reserve global beta daily cap.
    if state.config.beta_max_per_tx_micro_usdc > 0
        && challenge.amount_micro_usdc.as_u64() > state.config.beta_max_per_tx_micro_usdc
    {
        state
            .metrics
            .record_beta_cap_block("BETA_MAX_PER_TX_EXCEEDED");
        return error_response_with_reason(
            StatusCode::FORBIDDEN,
            ErrorCode::BetaCapExceeded,
            format!(
                "request price {} exceeds capped beta per-tx limit {}",
                challenge.amount_micro_usdc.as_u64(),
                state.config.beta_max_per_tx_micro_usdc
            ),
            Some(request_id),
            Some("BETA_MAX_PER_TX_EXCEEDED"),
        );
    }

    let beta_reservation: Option<BetaCapReservation> = match run_reserve_beta_cap(
        &mut state.redis,
        request_id,
        challenge.amount_micro_usdc,
        state.config.beta_global_daily_cap_micro_usdc,
        &utc_date,
    )
    .await
    {
        Ok(Ok(res)) => res,
        Ok(Err(BetaCapBlock {
            status,
            error_code,
            reason,
            message,
        })) => {
            state.metrics.record_beta_cap_block(reason);
            return error_response_with_reason(
                status,
                error_code,
                message,
                Some(request_id),
                Some(reason),
            );
        }
        Err(err) => {
            tracing::error!(%request_id, error = %err, "redis beta cap script failed (fail closed)");
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "beta cap state store unavailable",
                Some(request_id),
            );
        }
    };

    // 5. Server-Side Atomic Wallet Firewall (when policy key present or required),
    //    or Phase 2 backward-compatible nonce lock when policy key absent & optional.
    let mut active_policy_id: Option<Uuid> = None;
    let mut firewall_reservation: Option<FirewallReservation> = None;

    if let Some(ref raw_key) = raw_policy_key {
        let policy = match lookup_policy_constant_time(&state.db, raw_key).await {
            Ok(Some(p)) => p,
            Ok(None) => {
                rollback_all_reservations(
                    &mut state.redis,
                    None,
                    beta_reservation.as_ref(),
                    request_id,
                )
                .await;
                state.metrics.record_firewall_block("INVALID_POLICY_KEY");
                record_firewall_block(
                    &state.db,
                    &route,
                    None,
                    Some(&payer_hex),
                    &payee_hex,
                    Some(&nonce_hex),
                    &current_request_hash_hex,
                    challenge.amount_micro_usdc,
                    fee_amount,
                    request_id,
                    "INVALID_POLICY_KEY",
                )
                .await;
                return error_response_with_reason(
                    StatusCode::FORBIDDEN,
                    ErrorCode::FirewallPolicyBlocked,
                    "invalid agent policy key",
                    Some(request_id),
                    Some("INVALID_POLICY_KEY"),
                );
            }
            Err(err) => {
                rollback_all_reservations(
                    &mut state.redis,
                    None,
                    beta_reservation.as_ref(),
                    request_id,
                )
                .await;
                tracing::error!(%request_id, error = %err, "policy lookup failed (fail closed)");
                return error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    ErrorCode::ServiceUnavailable,
                    "policy store unavailable",
                    Some(request_id),
                );
            }
        };

        let policy_id = policy.id;
        active_policy_id = Some(policy_id);

        let (daily_limit_micro, max_rpm, loop_threshold_10s) = match validate_static_policy(
            &policy,
            verified.from,
            &route.slug,
            challenge.amount_micro_usdc,
        ) {
            Ok(limits) => limits,
            Err(FirewallBlock {
                status,
                error_code,
                reason,
                message,
            }) => {
                rollback_all_reservations(
                    &mut state.redis,
                    None,
                    beta_reservation.as_ref(),
                    request_id,
                )
                .await;
                state.metrics.record_firewall_block(reason);
                record_firewall_block(
                    &state.db,
                    &route,
                    Some(policy_id),
                    Some(&payer_hex),
                    &payee_hex,
                    Some(&nonce_hex),
                    &current_request_hash_hex,
                    challenge.amount_micro_usdc,
                    fee_amount,
                    request_id,
                    reason,
                )
                .await;
                return error_response_with_reason(
                    status,
                    error_code,
                    message,
                    Some(request_id),
                    Some(reason),
                );
            }
        };

        match run_reserve_and_check(
            &mut state.redis,
            ReserveCheckParams {
                policy_id,
                nonce_key: &nonce_key,
                request_hash_hex: &current_request_hash_hex,
                payer_hex: &payer_hex,
                price_micro_usdc: challenge.amount_micro_usdc,
                daily_limit_micro,
                max_rpm,
                loop_threshold_10s,
                request_id,
                nonce_ttl_secs: NONCE_REPLAY_TTL_SECS,
                utc_date: &utc_date,
                now_ms: unix_now_ms(),
            },
        )
        .await
        {
            Ok(Ok(reservation)) => {
                firewall_reservation = Some(reservation);
            }
            Ok(Err(FirewallBlock {
                status,
                error_code,
                reason,
                message,
            })) => {
                rollback_all_reservations(
                    &mut state.redis,
                    None,
                    beta_reservation.as_ref(),
                    request_id,
                )
                .await;
                state.metrics.record_firewall_block(reason);
                record_firewall_block(
                    &state.db,
                    &route,
                    Some(policy_id),
                    Some(&payer_hex),
                    &payee_hex,
                    Some(&nonce_hex),
                    &current_request_hash_hex,
                    challenge.amount_micro_usdc,
                    fee_amount,
                    request_id,
                    reason,
                )
                .await;
                return error_response_with_reason(
                    status,
                    error_code,
                    message,
                    Some(request_id),
                    Some(reason),
                );
            }
            Err(err) => {
                rollback_all_reservations(
                    &mut state.redis,
                    None,
                    beta_reservation.as_ref(),
                    request_id,
                )
                .await;
                tracing::error!(%request_id, %policy_id, error = %err, "redis firewall script failed (fail closed)");
                return error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    ErrorCode::ServiceUnavailable,
                    "firewall state store unavailable",
                    Some(request_id),
                );
            }
        }
    } else if state.config.require_agent_policy {
        rollback_all_reservations(
            &mut state.redis,
            None,
            beta_reservation.as_ref(),
            request_id,
        )
        .await;
        state.metrics.record_firewall_block("POLICY_KEY_REQUIRED");
        record_firewall_block(
            &state.db,
            &route,
            None,
            Some(&payer_hex),
            &payee_hex,
            Some(&nonce_hex),
            &current_request_hash_hex,
            challenge.amount_micro_usdc,
            fee_amount,
            request_id,
            "POLICY_KEY_REQUIRED",
        )
        .await;
        return error_response_with_reason(
            StatusCode::FORBIDDEN,
            ErrorCode::FirewallPolicyBlocked,
            "X-AGENT-POLICY-KEY header is required",
            Some(request_id),
            Some("POLICY_KEY_REQUIRED"),
        );
    } else {
        // Phase 2 backward-compatible atomic anti-replay lock: SET nonce:{nonce} {payer} NX EX 300
        let lock_res: RedisValue = match redis::cmd("SET")
            .arg(&nonce_key)
            .arg(&payer_hex)
            .arg("NX")
            .arg("EX")
            .arg(NONCE_REPLAY_TTL_SECS)
            .query_async(&mut state.redis)
            .await
        {
            Ok(v) => v,
            Err(err) => {
                rollback_all_reservations(
                    &mut state.redis,
                    None,
                    beta_reservation.as_ref(),
                    request_id,
                )
                .await;
                tracing::error!(%request_id, error = %err, "redis atomic replay lock failed (fail closed)");
                return error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    ErrorCode::ServiceUnavailable,
                    "payment state store unavailable",
                    Some(request_id),
                );
            }
        };

        if matches!(lock_res, RedisValue::Nil) {
            rollback_all_reservations(
                &mut state.redis,
                None,
                beta_reservation.as_ref(),
                request_id,
            )
            .await;
            return error_response(
                StatusCode::CONFLICT,
                ErrorCode::NonceReplayDetected,
                "payment nonce replay detected",
                Some(request_id),
            );
        }
    }

    // 6. Read-only RPC verification: balanceOf(payer) >= amount && !authorizationState(payer, nonce)
    let balance = match state
        .rpc
        .usdc_balance_of(state.config.usdc_address, verified.from)
        .await
    {
        Ok(b) => b,
        Err(err) => {
            tracing::error!(%request_id, error = %err, "RPC balanceOf check failed (fail closed)");
            rollback_all_reservations(
                &mut state.redis,
                firewall_reservation.as_ref(),
                beta_reservation.as_ref(),
                request_id,
            )
            .await;
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "blockchain RPC unavailable",
                Some(request_id),
            );
        }
    };
    if balance < U256::from(challenge.amount_micro_usdc.as_u64()) {
        rollback_all_reservations(
            &mut state.redis,
            firewall_reservation.as_ref(),
            beta_reservation.as_ref(),
            request_id,
        )
        .await;
        return error_response(
            StatusCode::PAYMENT_REQUIRED,
            ErrorCode::PaymentInvalidProof,
            "insufficient USDC balance",
            Some(request_id),
        );
    }

    let auth_used = match state
        .rpc
        .usdc_authorization_state(state.config.usdc_address, verified.from, verified.nonce)
        .await
    {
        Ok(used) => used,
        Err(err) => {
            tracing::error!(%request_id, error = %err, "RPC authorizationState check failed (fail closed)");
            rollback_all_reservations(
                &mut state.redis,
                firewall_reservation.as_ref(),
                beta_reservation.as_ref(),
                request_id,
            )
            .await;
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ErrorCode::ServiceUnavailable,
                "blockchain RPC unavailable",
                Some(request_id),
            );
        }
    };
    if auth_used {
        rollback_all_reservations(
            &mut state.redis,
            firewall_reservation.as_ref(),
            beta_reservation.as_ref(),
            request_id,
        )
        .await;
        return error_response(
            StatusCode::CONFLICT,
            ErrorCode::NonceReplayDetected,
            "payment authorization already used on-chain",
            Some(request_id),
        );
    }

    // 7. Forward sanitized request to upstream via SSRF-guarded, IP-pinned client.
    let started = Instant::now();
    let req_id_hdr = request_id_header_value(request_id);
    let ledger_id = Uuid::new_v4();

    let forward_result = forward_request(ForwardParams {
        http_client: &state.http_client,
        target_url: &target_url,
        method: &method,
        incoming_headers: &headers,
        body,
        request_id_header: &req_id_hdr,
        verified_payer: Some(&payer_hex),
        allow_local_upstream: state.config.allow_local_upstream,
        request_timeout: Duration::from_secs(state.config.upstream_timeout_secs),
    })
    .await;

    let latency_ms = latency_millis(started);

    match forward_result {
        Ok(upstream) if upstream.status.is_success() => {
            let ledger_row = NewLedgerRow {
                id: ledger_id,
                request_id,
                route_id: route.id,
                policy_id: active_policy_id,
                payer_wallet: payer_hex.clone(),
                payee_wallet: payee_hex,
                nonce: nonce_hex.clone(),
                request_hash: current_request_hash_hex.clone(),
                network: challenge.network.clone(),
                amount_micro_usdc: challenge.amount_micro_usdc,
                fee_micro_usdc: fee_amount,
                status: "settling",
                block_reason: None,
                upstream_status: Some(i32::from(upstream.status.as_u16())),
                latency_ms,
            };

            if let Err(err) = state.db.insert_ledger(&ledger_row).await {
                tracing::error!(%request_id, %ledger_id, error = %err, "failed to insert settling ledger row");
                rollback_all_reservations(
                    &mut state.redis,
                    firewall_reservation.as_ref(),
                    beta_reservation.as_ref(),
                    request_id,
                )
                .await;
                return error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    ErrorCode::ServiceUnavailable,
                    "failed to record payment ledger entry",
                    Some(request_id),
                );
            }

            let event = SettlementEvent {
                event_id: Uuid::new_v4(),
                ledger_id,
                request_id,
                route_id: route.id,
                policy_id: active_policy_id,
                network: challenge.network.clone(),
                provider_wallet: format!("{provider:#x}"),
                fee_bps: challenge.fee_bps,
                salt: challenge.salt.clone(),
                authorization: proof.authorization.clone(),
                signature: proof.signature.clone(),
                amount_micro_usdc: challenge.amount_micro_usdc,
                fee_micro_usdc: fee_amount,
                request_hash: current_request_hash_hex,
                created_at: Utc::now(),
            };

            let event_json = match serde_json::to_string(&event) {
                Ok(j) => j,
                Err(err) => {
                    tracing::error!(%request_id, %ledger_id, error = %err, "failed to serialize settlement event");
                    rollback_all_reservations(
                        &mut state.redis,
                        firewall_reservation.as_ref(),
                        beta_reservation.as_ref(),
                        request_id,
                    )
                    .await;
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        ErrorCode::InternalError,
                        "failed to enqueue settlement",
                        Some(request_id),
                    );
                }
            };

            let xadd_res: Result<String, redis::RedisError> = redis::cmd("XADD")
                .arg(&state.config.stream_key)
                .arg("*")
                .arg("payload")
                .arg(&event_json)
                .query_async(&mut state.redis)
                .await;

            if let Err(err) = xadd_res {
                tracing::error!(%request_id, %ledger_id, error = %err, "failed to XADD settlement event");
                rollback_all_reservations(
                    &mut state.redis,
                    firewall_reservation.as_ref(),
                    beta_reservation.as_ref(),
                    request_id,
                )
                .await;
                return error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    ErrorCode::ServiceUnavailable,
                    "settlement queue unavailable",
                    Some(request_id),
                );
            }

            let payment_response = PaymentResponseHeader {
                request_id,
                ledger_id: Some(ledger_id),
                status: SettlementStatus::Queued,
                tx_hash: None,
                network: challenge.network,
                payer: payer_hex,
                amount_micro_usdc: challenge.amount_micro_usdc,
                fee_micro_usdc: fee_amount,
            };

            let encoded_resp = match encode_base64_json(&payment_response) {
                Ok(e) => e,
                Err(_) => {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        ErrorCode::InternalError,
                        "failed to encode payment response header",
                        Some(request_id),
                    );
                }
            };

            let mut resp = (upstream.status, upstream.body).into_response();
            *resp.headers_mut() = upstream.headers;
            if let Ok(hdr_val) = HeaderValue::from_str(&encoded_resp) {
                resp.headers_mut().insert(HEADER_PAYMENT_RESPONSE, hdr_val);
            }
            if let Some(ref res) = firewall_reservation {
                if let Ok(rem_val) =
                    HeaderValue::from_str(&res.daily_remaining_micro.as_u64().to_string())
                {
                    resp.headers_mut()
                        .insert(HEADER_FIREWALL_DAILY_REMAINING, rem_val);
                }
            }
            resp
        }
        Ok(upstream) => {
            rollback_all_reservations(
                &mut state.redis,
                firewall_reservation.as_ref(),
                beta_reservation.as_ref(),
                request_id,
            )
            .await;
            let upstream_code = upstream.status.as_u16();
            let ledger_row = NewLedgerRow {
                id: ledger_id,
                request_id,
                route_id: route.id,
                policy_id: active_policy_id,
                payer_wallet: payer_hex,
                payee_wallet: payee_hex,
                nonce: nonce_hex,
                request_hash: current_request_hash_hex,
                network: challenge.network,
                amount_micro_usdc: challenge.amount_micro_usdc,
                fee_micro_usdc: fee_amount,
                status: "aborted_upstream_fail",
                block_reason: None,
                upstream_status: Some(i32::from(upstream_code)),
                latency_ms,
            };
            if let Err(err) = state.db.insert_ledger(&ledger_row).await {
                tracing::error!(%request_id, %ledger_id, error = %err, "failed to record aborted_upstream_fail ledger row");
            }

            if upstream.status.is_server_error() {
                error_response(
                    StatusCode::BAD_GATEWAY,
                    ErrorCode::UpstreamBadResponse,
                    format!("upstream returned status {upstream_code}; payment aborted"),
                    Some(request_id),
                )
            } else {
                let mut resp = (upstream.status, upstream.body).into_response();
                *resp.headers_mut() = upstream.headers;
                resp
            }
        }
        Err(ForwardError::SsrfBlocked(err)) => {
            tracing::warn!(%request_id, error = %err, "SSRF guard blocked upstream");
            rollback_all_reservations(
                &mut state.redis,
                firewall_reservation.as_ref(),
                beta_reservation.as_ref(),
                request_id,
            )
            .await;
            let ledger_row = NewLedgerRow {
                id: ledger_id,
                request_id,
                route_id: route.id,
                policy_id: active_policy_id,
                payer_wallet: payer_hex,
                payee_wallet: payee_hex,
                nonce: nonce_hex,
                request_hash: current_request_hash_hex,
                network: challenge.network,
                amount_micro_usdc: challenge.amount_micro_usdc,
                fee_micro_usdc: fee_amount,
                status: "aborted_upstream_fail",
                block_reason: None,
                upstream_status: None,
                latency_ms,
            };
            if let Err(e) = state.db.insert_ledger(&ledger_row).await {
                tracing::error!(%request_id, %ledger_id, error = %e, "failed to record SSRF-aborted ledger row");
            }
            error_response(
                StatusCode::FORBIDDEN,
                ErrorCode::UpstreamBlockedSsrf,
                "upstream target blocked by SSRF policy",
                Some(request_id),
            )
        }
        Err(ForwardError::Timeout) => {
            rollback_all_reservations(
                &mut state.redis,
                firewall_reservation.as_ref(),
                beta_reservation.as_ref(),
                request_id,
            )
            .await;
            let ledger_row = NewLedgerRow {
                id: ledger_id,
                request_id,
                route_id: route.id,
                policy_id: active_policy_id,
                payer_wallet: payer_hex,
                payee_wallet: payee_hex,
                nonce: nonce_hex,
                request_hash: current_request_hash_hex,
                network: challenge.network,
                amount_micro_usdc: challenge.amount_micro_usdc,
                fee_micro_usdc: fee_amount,
                status: "aborted_upstream_fail",
                block_reason: None,
                upstream_status: None,
                latency_ms,
            };
            if let Err(e) = state.db.insert_ledger(&ledger_row).await {
                tracing::error!(%request_id, %ledger_id, error = %e, "failed to record timeout ledger row");
            }
            error_response(
                StatusCode::GATEWAY_TIMEOUT,
                ErrorCode::UpstreamTimeout,
                "upstream request timed out; payment aborted",
                Some(request_id),
            )
        }
        Err(err) => {
            tracing::warn!(%request_id, error = %err, "upstream transport failure");
            rollback_all_reservations(
                &mut state.redis,
                firewall_reservation.as_ref(),
                beta_reservation.as_ref(),
                request_id,
            )
            .await;
            let ledger_row = NewLedgerRow {
                id: ledger_id,
                request_id,
                route_id: route.id,
                policy_id: active_policy_id,
                payer_wallet: payer_hex,
                payee_wallet: payee_hex,
                nonce: nonce_hex,
                request_hash: current_request_hash_hex,
                network: challenge.network,
                amount_micro_usdc: challenge.amount_micro_usdc,
                fee_micro_usdc: fee_amount,
                status: "aborted_upstream_fail",
                block_reason: None,
                upstream_status: None,
                latency_ms,
            };
            if let Err(e) = state.db.insert_ledger(&ledger_row).await {
                tracing::error!(%request_id, %ledger_id, error = %e, "failed to record transport-error ledger row");
            }
            error_response(
                StatusCode::BAD_GATEWAY,
                ErrorCode::UpstreamBadResponse,
                "upstream request failed; payment aborted",
                Some(request_id),
            )
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn issue_challenge(
    state: &mut AppState,
    route: &PaidRouteRecord,
    provider: Address,
    amount: MicroUsdc,
    fee_amount: MicroUsdc,
    fee_bps: u16,
    request_hash: B256,
    request_hash_hex: String,
    resource: &str,
    request_id: Uuid,
) -> Response {
    let mut salt_bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut salt_bytes);
    let salt = B256::from(salt_bytes);
    let salt_hex = format!("{salt:#x}");

    let nonce = compute_nonce(
        state.config.chain_id,
        state.config.splitter_address,
        provider,
        fee_bps,
        request_hash,
        salt,
    );
    let nonce_hex = format!("{nonce:#x}");
    let expires_at = unix_now().saturating_add(CHALLENGE_TTL_SECS);

    let record = ChallengeRecord {
        route_id: route.id,
        request_id,
        request_hash: request_hash_hex.clone(),
        salt: salt_hex.clone(),
        amount_micro_usdc: amount,
        fee_bps,
        provider_wallet: format!("{provider:#x}"),
        network: route.network.clone(),
        expires_at,
    };

    let record_json = match serde_json::to_string(&record) {
        Ok(j) => j,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::InternalError,
                "failed to serialize challenge",
                Some(request_id),
            );
        }
    };

    let challenge_key = challenge_redis_key(&nonce_hex);
    let store_res: Result<(), redis::RedisError> = state
        .redis
        .set_ex(&challenge_key, &record_json, CHALLENGE_TTL_SECS)
        .await;
    if let Err(err) = store_res {
        tracing::error!(%request_id, error = %err, "failed to store challenge in Redis (fail closed)");
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::ServiceUnavailable,
            "payment state store unavailable",
            Some(request_id),
        );
    }

    let challenge = PaymentRequiredChallenge {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id,
        network: route.network.clone(),
        chain_id: state.config.chain_id,
        asset: format!("{:#x}", state.config.usdc_address),
        pay_to: format!("{:#x}", state.config.splitter_address),
        provider: format!("{provider:#x}"),
        amount_micro_usdc: amount,
        fee_micro_usdc: fee_amount,
        fee_bps,
        request_hash: request_hash_hex,
        salt: salt_hex,
        nonce: nonce_hex,
        valid_before: expires_at,
        resource: resource.to_owned(),
        eip712_name: state.config.eip712_name.clone(),
        eip712_version: state.config.eip712_version.clone(),
    };

    let encoded = match encode_base64_json(&challenge) {
        Ok(e) => e,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::InternalError,
                "failed to encode payment challenge",
                Some(request_id),
            );
        }
    };

    let mut resp = error_response(
        StatusCode::PAYMENT_REQUIRED,
        ErrorCode::PaymentRequired,
        "payment required to access this resource",
        Some(request_id),
    );
    if let Ok(val) = HeaderValue::from_str(&encoded) {
        resp.headers_mut().insert(HEADER_PAYMENT_REQUIRED, val);
    }
    resp.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    resp
}
