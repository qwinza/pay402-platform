use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

use alloy_primitives::Address;
use axum::http::StatusCode;
use chrono::Utc;
use pay402_core::{ErrorCode, MicroUsdc};
use redis::aio::ConnectionManager;
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use crate::db::AgentPolicyRecord;

/// Embedded atomic firewall check-and-reserve Lua script.
pub const RESERVE_AND_CHECK_LUA: &str = include_str!("lua/reserve_and_check.lua");

/// Embedded atomic idempotent daily spend rollback Lua script.
pub const ROLLBACK_DAILY_SPEND_LUA: &str = include_str!("lua/rollback_daily_spend.lua");

/// Embedded atomic global emergency pause + capped beta daily quota Lua script.
pub const RESERVE_BETA_CAP_LUA: &str = include_str!("lua/reserve_beta_cap.lua");

/// Embedded atomic idempotent capped beta daily quota rollback Lua script.
pub const ROLLBACK_BETA_CAP_LUA: &str = include_str!("lua/rollback_beta_cap.lua");

pub const GLOBAL_PAUSED_REDIS_KEY: &str = "fw:global:paused";
pub const ROLLBACK_GUARD_TTL_SECS: u64 = 3_600;
pub const DAILY_KEY_TTL_SECS: u64 = 90_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BetaCapReservation {
    pub daily_key: String,
    pub request_id: Uuid,
    pub amount_micro_usdc: MicroUsdc,
    pub remaining_micro_usdc: MicroUsdc,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BetaCapBlock {
    pub status: StatusCode,
    pub error_code: ErrorCode,
    pub reason: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirewallReservation {
    pub policy_id: Uuid,
    pub daily_key: String,
    pub request_id: Uuid,
    pub price_micro_usdc: MicroUsdc,
    pub daily_remaining_micro: MicroUsdc,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirewallBlock {
    pub status: StatusCode,
    pub error_code: ErrorCode,
    pub reason: &'static str,
    pub message: String,
}

#[derive(Debug, Error)]
pub enum FirewallError {
    #[error("redis firewall script failed: {0}")]
    Redis(#[from] redis::RedisError),
    #[error("invalid firewall script response: {0}")]
    InvalidResponse(String),
}

/// Computes the lowercase 64-char SHA-256 hex digest of a raw `X-AGENT-POLICY-KEY`.
/// Callers must never log the raw input key.
pub fn sha256_policy_key(raw_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw_key.as_bytes());
    hex::encode(hasher.finalize())
}

/// Constant-time byte-slice comparison using XOR accumulation to avoid timing leaks.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

pub fn utc_date_key() -> String {
    Utc::now().format("%Y-%m-%d").to_string()
}

pub fn unix_now_ms() -> u64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    u64::try_from(millis).unwrap_or(u64::MAX)
}

pub fn frozen_redis_key(policy_id: Uuid) -> String {
    format!("fw:frozen:{policy_id}")
}

pub fn rpm_redis_key(policy_id: Uuid) -> String {
    format!("fw:rpm:{policy_id}")
}

pub fn loop_redis_key(policy_id: Uuid, request_hash_hex: &str) -> String {
    format!(
        "fw:loop:{policy_id}:{}",
        request_hash_hex.to_ascii_lowercase()
    )
}

pub fn daily_redis_key(policy_id: Uuid, utc_date: &str) -> String {
    format!("fw:daily:{policy_id}:{utc_date}")
}

pub fn rollback_guard_redis_key(request_id: Uuid) -> String {
    format!("fw:rolledback:{request_id}")
}

pub fn beta_global_daily_redis_key(utc_date: &str) -> String {
    format!("fw:beta:global_daily:{utc_date}")
}

pub fn beta_rollback_guard_redis_key(request_id: Uuid) -> String {
    format!("fw:beta:rolledback:{request_id}")
}

/// Maps the raw `(code, detail)` tuple returned by `reserve_beta_cap.lua`.
pub fn parse_beta_cap_lua_result(
    code: i64,
    detail: &str,
) -> Result<Result<MicroUsdc, BetaCapBlock>, FirewallError> {
    match code {
        1 => {
            let remaining = detail.parse::<u64>().map_err(|e| {
                FirewallError::InvalidResponse(format!(
                    "expected integer beta remaining_micro_usdc, got '{detail}': {e}"
                ))
            })?;
            Ok(Ok(MicroUsdc::new(remaining)))
        }
        -1 => Ok(Err(BetaCapBlock {
            status: StatusCode::SERVICE_UNAVAILABLE,
            error_code: ErrorCode::GatewayPaused,
            reason: "GATEWAY_PAUSED",
            message: "Pay402 gateway is temporarily paused by operator".to_owned(),
        })),
        -2 => Ok(Err(BetaCapBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::BetaCapExceeded,
            reason: "BETA_GLOBAL_DAILY_CAP_EXCEEDED",
            message: "global capped beta daily limit exceeded".to_owned(),
        })),
        other => Err(FirewallError::InvalidResponse(format!(
            "unexpected reserve_beta_cap.lua status code {other}: {detail}"
        ))),
    }
}

/// Checks whether the global emergency pause flag (`fw:global:paused == "1"`) is active.
/// Fail-closed: any Redis error returns `Err(FirewallError)`.
pub async fn run_check_global_pause(
    redis: &mut ConnectionManager,
    utc_date: &str,
) -> Result<Result<(), BetaCapBlock>, FirewallError> {
    let daily_key = beta_global_daily_redis_key(utc_date);
    let (code, detail): (i64, String) = redis::Script::new(RESERVE_BETA_CAP_LUA)
        .key(GLOBAL_PAUSED_REDIS_KEY)
        .key(&daily_key)
        .arg("0")
        .arg("0")
        .arg(DAILY_KEY_TTL_SECS.to_string())
        .invoke_async(redis)
        .await?;

    match parse_beta_cap_lua_result(code, &detail)? {
        Ok(_) => Ok(Ok(())),
        Err(block) => Ok(Err(block)),
    }
}

/// Atomically checks `fw:global:paused` and reserves `amount` against the global beta daily cap.
/// When `global_daily_cap == 0` (uncapped), still checks global pause and returns `None`.
pub async fn run_reserve_beta_cap(
    redis: &mut ConnectionManager,
    request_id: Uuid,
    amount_micro_usdc: MicroUsdc,
    global_daily_cap_micro_usdc: u64,
    utc_date: &str,
) -> Result<Result<Option<BetaCapReservation>, BetaCapBlock>, FirewallError> {
    let daily_key = beta_global_daily_redis_key(utc_date);
    let (code, detail): (i64, String) = redis::Script::new(RESERVE_BETA_CAP_LUA)
        .key(GLOBAL_PAUSED_REDIS_KEY)
        .key(&daily_key)
        .arg(amount_micro_usdc.as_u64().to_string())
        .arg(global_daily_cap_micro_usdc.to_string())
        .arg(DAILY_KEY_TTL_SECS.to_string())
        .invoke_async(redis)
        .await?;

    match parse_beta_cap_lua_result(code, &detail)? {
        Ok(remaining_micro_usdc) => {
            if global_daily_cap_micro_usdc == 0 || amount_micro_usdc.as_u64() == 0 {
                Ok(Ok(None))
            } else {
                Ok(Ok(Some(BetaCapReservation {
                    daily_key,
                    request_id,
                    amount_micro_usdc,
                    remaining_micro_usdc,
                })))
            }
        }
        Err(block) => Ok(Err(block)),
    }
}

/// Atomically and idempotently rolls back a previous global beta daily cap reservation.
pub async fn run_rollback_beta_cap(
    redis: &mut ConnectionManager,
    reservation: &BetaCapReservation,
) -> Result<(bool, MicroUsdc), FirewallError> {
    let guard_key = beta_rollback_guard_redis_key(reservation.request_id);
    let (applied_code, updated_str): (i64, String) = redis::Script::new(ROLLBACK_BETA_CAP_LUA)
        .key(&guard_key)
        .key(&reservation.daily_key)
        .arg(reservation.amount_micro_usdc.as_u64().to_string())
        .arg(ROLLBACK_GUARD_TTL_SECS.to_string())
        .arg(DAILY_KEY_TTL_SECS.to_string())
        .invoke_async(redis)
        .await?;

    if applied_code != 0 && applied_code != 1 {
        return Err(FirewallError::InvalidResponse(format!(
            "unexpected rollback_beta_cap.lua status code {applied_code}: {updated_str}"
        )));
    }

    let updated = updated_str.parse::<u64>().map_err(|e| {
        FirewallError::InvalidResponse(format!(
            "expected integer updated beta daily_micro, got '{updated_str}': {e}"
        ))
    })?;

    Ok((applied_code == 1, MicroUsdc::new(updated)))
}

/// Validates static DB policy invariants before invoking Redis Lua:
/// 1. Wallet binding (`policy.agent_wallet == payer`, case-insensitive via `Address`)
/// 2. Kill-switch flag (`!policy.is_frozen`)
/// 3. Route whitelist (`allowed_route_slugs` empty OR contains `route_slug`)
/// 4. Per-call spend limit (`price <= policy.max_per_call_micro`)
///
/// Returns `(daily_limit_micro, max_rpm, loop_threshold_10s)`.
pub fn validate_static_policy(
    policy: &AgentPolicyRecord,
    payer: Address,
    route_slug: &str,
    price: MicroUsdc,
) -> Result<(MicroUsdc, u32, u32), FirewallBlock> {
    let policy_wallet = Address::from_str(&policy.agent_wallet).map_err(|_| FirewallBlock {
        status: StatusCode::FORBIDDEN,
        error_code: ErrorCode::FirewallPolicyBlocked,
        reason: "WALLET_BINDING_MISMATCH",
        message: "policy agent wallet configuration is invalid".to_owned(),
    })?;

    if policy_wallet != payer {
        return Err(FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "WALLET_BINDING_MISMATCH",
            message: "payment signer wallet does not match policy agent_wallet".to_owned(),
        });
    }

    if policy.is_frozen {
        return Err(FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "KILL_SWITCH_ACTIVE",
            message: "agent policy kill-switch is active".to_owned(),
        });
    }

    if !policy.allowed_route_slugs.is_empty()
        && !policy
            .allowed_route_slugs
            .iter()
            .any(|allowed| allowed == route_slug)
    {
        return Err(FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "ROUTE_NOT_WHITELISTED",
            message: format!("route '{route_slug}' is not allowed by agent policy"),
        });
    }

    let max_per_call =
        MicroUsdc::try_from(policy.max_per_call_micro).map_err(|_| FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "MAX_PER_CALL_EXCEEDED",
            message: "policy max_per_call_micro configuration is invalid".to_owned(),
        })?;

    if price > max_per_call {
        return Err(FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "MAX_PER_CALL_EXCEEDED",
            message: format!(
                "request price {} exceeds policy max_per_call_micro {}",
                price.as_u64(),
                max_per_call.as_u64()
            ),
        });
    }

    let daily_limit = MicroUsdc::try_from(policy.daily_limit_micro).map_err(|_| FirewallBlock {
        status: StatusCode::FORBIDDEN,
        error_code: ErrorCode::FirewallPolicyBlocked,
        reason: "DAILY_LIMIT_EXCEEDED",
        message: "policy daily_limit_micro configuration is invalid".to_owned(),
    })?;

    let max_rpm = u32::try_from(policy.max_rpm)
        .ok()
        .filter(|&v| v > 0)
        .ok_or_else(|| FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "RPM_LIMIT_EXCEEDED",
            message: "policy max_rpm configuration is invalid".to_owned(),
        })?;

    let loop_threshold = u32::try_from(policy.loop_threshold_10s)
        .ok()
        .filter(|&v| v > 0)
        .ok_or_else(|| FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "LOOP_DETECTED",
            message: "policy loop_threshold_10s configuration is invalid".to_owned(),
        })?;

    Ok((daily_limit, max_rpm, loop_threshold))
}

/// Maps the raw `(code, detail)` tuple returned by `reserve_and_check.lua`
/// into remaining daily budget or a structured [`FirewallBlock`].
pub fn parse_reserve_lua_result(
    code: i64,
    detail: &str,
) -> Result<Result<MicroUsdc, FirewallBlock>, FirewallError> {
    match code {
        1 => {
            let remaining = detail.parse::<u64>().map_err(|e| {
                FirewallError::InvalidResponse(format!(
                    "expected integer daily_remaining_micro, got '{detail}': {e}"
                ))
            })?;
            Ok(Ok(MicroUsdc::new(remaining)))
        }
        -1 => Ok(Err(FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "KILL_SWITCH_ACTIVE",
            message: "agent policy kill-switch is active".to_owned(),
        })),
        -2 => Ok(Err(FirewallBlock {
            status: StatusCode::CONFLICT,
            error_code: ErrorCode::NonceReplayDetected,
            reason: "NONCE_REPLAY_DETECTED",
            message: "payment nonce has already been used".to_owned(),
        })),
        -3 => Ok(Err(FirewallBlock {
            status: StatusCode::TOO_MANY_REQUESTS,
            error_code: ErrorCode::FirewallRpmExceeded,
            reason: "RPM_LIMIT_EXCEEDED",
            message: "agent policy requests-per-minute limit exceeded".to_owned(),
        })),
        -4 => Ok(Err(FirewallBlock {
            status: StatusCode::TOO_MANY_REQUESTS,
            error_code: ErrorCode::FirewallLoopDetected,
            reason: "LOOP_DETECTED",
            message: "repeated identical request loop detected within 10s window".to_owned(),
        })),
        -5 => Ok(Err(FirewallBlock {
            status: StatusCode::FORBIDDEN,
            error_code: ErrorCode::FirewallPolicyBlocked,
            reason: "DAILY_LIMIT_EXCEEDED",
            message: "agent policy daily spending limit exceeded".to_owned(),
        })),
        other => Err(FirewallError::InvalidResponse(format!(
            "unexpected reserve_and_check.lua status code {other}: {detail}"
        ))),
    }
}

pub struct ReserveCheckParams<'a> {
    pub policy_id: Uuid,
    pub nonce_key: &'a str,
    pub request_hash_hex: &'a str,
    pub payer_hex: &'a str,
    pub price_micro_usdc: MicroUsdc,
    pub daily_limit_micro: MicroUsdc,
    pub max_rpm: u32,
    pub loop_threshold_10s: u32,
    pub request_id: Uuid,
    pub nonce_ttl_secs: u64,
    pub utc_date: &'a str,
    pub now_ms: u64,
}

/// Runs `reserve_and_check.lua` atomically in Redis.
/// Fail-closed: any Redis error returns `Err(FirewallError)`.
pub async fn run_reserve_and_check(
    redis: &mut ConnectionManager,
    params: ReserveCheckParams<'_>,
) -> Result<Result<FirewallReservation, FirewallBlock>, FirewallError> {
    let frozen_key = frozen_redis_key(params.policy_id);
    let rpm_key = rpm_redis_key(params.policy_id);
    let loop_key = loop_redis_key(params.policy_id, params.request_hash_hex);
    let daily_key = daily_redis_key(params.policy_id, params.utc_date);

    let (code, detail): (i64, String) = redis::Script::new(RESERVE_AND_CHECK_LUA)
        .key(&frozen_key)
        .key(params.nonce_key)
        .key(&rpm_key)
        .key(&loop_key)
        .key(&daily_key)
        .arg(params.payer_hex)
        .arg(params.price_micro_usdc.as_u64().to_string())
        .arg(params.daily_limit_micro.as_u64().to_string())
        .arg(params.max_rpm.to_string())
        .arg(params.loop_threshold_10s.to_string())
        .arg(params.now_ms.to_string())
        .arg(params.request_id.to_string())
        .arg(params.nonce_ttl_secs.to_string())
        .invoke_async(redis)
        .await?;

    match parse_reserve_lua_result(code, &detail)? {
        Ok(daily_remaining_micro) => Ok(Ok(FirewallReservation {
            policy_id: params.policy_id,
            daily_key,
            request_id: params.request_id,
            price_micro_usdc: params.price_micro_usdc,
            daily_remaining_micro,
        })),
        Err(block) => Ok(Err(block)),
    }
}

/// Runs `rollback_daily_spend.lua` atomically and idempotently.
/// Returns `Ok((applied, updated_daily_micro))` without ever deleting `nonce:{nonce_hex}`.
pub async fn run_rollback_daily_spend(
    redis: &mut ConnectionManager,
    reservation: &FirewallReservation,
) -> Result<(bool, MicroUsdc), FirewallError> {
    let guard_key = rollback_guard_redis_key(reservation.request_id);
    let (applied_code, updated_str): (i64, String) = redis::Script::new(ROLLBACK_DAILY_SPEND_LUA)
        .key(&guard_key)
        .key(&reservation.daily_key)
        .arg(reservation.price_micro_usdc.as_u64().to_string())
        .arg(ROLLBACK_GUARD_TTL_SECS.to_string())
        .arg(DAILY_KEY_TTL_SECS.to_string())
        .invoke_async(redis)
        .await?;

    if applied_code != 0 && applied_code != 1 {
        return Err(FirewallError::InvalidResponse(format!(
            "unexpected rollback_daily_spend.lua status code {applied_code}: {updated_str}"
        )));
    }

    let updated = updated_str.parse::<u64>().map_err(|e| {
        FirewallError::InvalidResponse(format!(
            "expected integer updated_daily_micro, got '{updated_str}': {e}"
        ))
    })?;

    Ok((applied_code == 1, MicroUsdc::new(updated)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_policy(wallet: &str) -> AgentPolicyRecord {
        AgentPolicyRecord {
            id: Uuid::new_v4(),
            agent_wallet: wallet.to_owned(),
            policy_api_key_hash: sha256_policy_key("pk_test_secret_123"),
            max_per_call_micro: 1_000_000,
            daily_limit_micro: 5_000_000,
            max_rpm: 10,
            loop_threshold_10s: 3,
            allowed_route_slugs: vec!["route-a".to_owned(), "route-b".to_owned()],
            is_frozen: false,
        }
    }

    #[test]
    fn sha256_policy_key_matches_known_vector() {
        let digest = sha256_policy_key("hello");
        assert_eq!(
            digest,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert_eq!(digest.len(), 64);
    }

    #[test]
    fn constant_time_eq_works_for_equal_and_different_slices() {
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
    }

    #[test]
    fn static_policy_checks_enforce_wallet_binding_freeze_whitelist_and_per_call() {
        let payer = Address::from_str("0x90f79bf6eb2c4f870365e785982e1f101e93b906").unwrap();
        let other = Address::from_str("0x15d34aaf54267db7d7c367839aaf71a00a2c6a65").unwrap();
        // Mixed-case EIP-55 policy wallet should match lowercase payer address.
        let mut policy = sample_policy("0x90F79bf6EB2c4f870365E785982E1f101E93b906");

        let ok = validate_static_policy(&policy, payer, "route-a", MicroUsdc::new(1_000_000))
            .expect("boundary price should pass");
        assert_eq!(ok, (MicroUsdc::new(5_000_000), 10, 3));

        // Wallet binding mismatch
        let err =
            validate_static_policy(&policy, other, "route-a", MicroUsdc::new(100)).unwrap_err();
        assert_eq!(err.status, StatusCode::FORBIDDEN);
        assert_eq!(err.error_code, ErrorCode::FirewallPolicyBlocked);
        assert_eq!(err.reason, "WALLET_BINDING_MISMATCH");

        // Route not whitelisted
        let err =
            validate_static_policy(&policy, payer, "route-z", MicroUsdc::new(100)).unwrap_err();
        assert_eq!(err.reason, "ROUTE_NOT_WHITELISTED");

        // Empty whitelist allows any route
        policy.allowed_route_slugs.clear();
        assert!(validate_static_policy(&policy, payer, "route-z", MicroUsdc::new(100)).is_ok());

        // Max per call exceeded
        let err = validate_static_policy(&policy, payer, "route-a", MicroUsdc::new(1_000_001))
            .unwrap_err();
        assert_eq!(err.reason, "MAX_PER_CALL_EXCEEDED");

        // Frozen kill-switch
        policy.is_frozen = true;
        let err =
            validate_static_policy(&policy, payer, "route-a", MicroUsdc::new(100)).unwrap_err();
        assert_eq!(err.reason, "KILL_SWITCH_ACTIVE");
    }

    #[test]
    fn parse_reserve_lua_result_maps_all_codes() {
        assert_eq!(
            parse_reserve_lua_result(1, "4000000").unwrap().unwrap(),
            MicroUsdc::new(4_000_000)
        );

        let frozen = parse_reserve_lua_result(-1, "KILL_SWITCH_ACTIVE")
            .unwrap()
            .unwrap_err();
        assert_eq!(frozen.status, StatusCode::FORBIDDEN);
        assert_eq!(frozen.error_code, ErrorCode::FirewallPolicyBlocked);
        assert_eq!(frozen.reason, "KILL_SWITCH_ACTIVE");

        let replay = parse_reserve_lua_result(-2, "NONCE_REPLAY_DETECTED")
            .unwrap()
            .unwrap_err();
        assert_eq!(replay.status, StatusCode::CONFLICT);
        assert_eq!(replay.error_code, ErrorCode::NonceReplayDetected);

        let rpm = parse_reserve_lua_result(-3, "RPM_LIMIT_EXCEEDED")
            .unwrap()
            .unwrap_err();
        assert_eq!(rpm.status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(rpm.error_code, ErrorCode::FirewallRpmExceeded);

        let loop_err = parse_reserve_lua_result(-4, "LOOP_DETECTED")
            .unwrap()
            .unwrap_err();
        assert_eq!(loop_err.status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(loop_err.error_code, ErrorCode::FirewallLoopDetected);

        let daily = parse_reserve_lua_result(-5, "DAILY_LIMIT_EXCEEDED")
            .unwrap()
            .unwrap_err();
        assert_eq!(daily.status, StatusCode::FORBIDDEN);
        assert_eq!(daily.error_code, ErrorCode::FirewallPolicyBlocked);
        assert_eq!(daily.reason, "DAILY_LIMIT_EXCEEDED");

        assert!(parse_reserve_lua_result(-99, "INVALID_FIREWALL_ARGS").is_err());
    }

    #[test]
    fn parse_beta_cap_lua_result_maps_all_codes() {
        assert_eq!(
            parse_beta_cap_lua_result(1, "4000000").unwrap().unwrap(),
            MicroUsdc::new(4_000_000)
        );
        let paused = parse_beta_cap_lua_result(-1, "GATEWAY_PAUSED")
            .unwrap()
            .unwrap_err();
        assert_eq!(paused.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(paused.error_code, ErrorCode::GatewayPaused);
        assert_eq!(paused.reason, "GATEWAY_PAUSED");

        let exceeded = parse_beta_cap_lua_result(-2, "BETA_GLOBAL_DAILY_CAP_EXCEEDED")
            .unwrap()
            .unwrap_err();
        assert_eq!(exceeded.status, StatusCode::FORBIDDEN);
        assert_eq!(exceeded.error_code, ErrorCode::BetaCapExceeded);
        assert_eq!(exceeded.reason, "BETA_GLOBAL_DAILY_CAP_EXCEEDED");

        assert!(parse_beta_cap_lua_result(-99, "INVALID_BETA_CAP_ARGS").is_err());
    }

    #[tokio::test]
    async fn beta_cap_lua_enforces_pause_cap_and_idempotent_rollback() {
        let require_redis = std::env::var("PAY402_REQUIRE_REDIS_TESTS").as_deref() == Ok("1");
        let redis_url =
            std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379".to_owned());

        let client = match redis::Client::open(redis_url.as_str()) {
            Ok(c) => c,
            Err(err) if !require_redis => {
                eprintln!("skipping Redis beta cap Lua test (invalid REDIS_URL): {err}");
                return;
            }
            Err(err) => panic!("REDIS_URL invalid while PAY402_REQUIRE_REDIS_TESTS=1: {err}"),
        };

        let mut conn = match ConnectionManager::new(client).await {
            Ok(c) => c,
            Err(err) if !require_redis => {
                eprintln!("skipping Redis beta cap Lua test (Redis unreachable): {err}");
                return;
            }
            Err(err) => panic!("Redis unreachable while PAY402_REQUIRE_REDIS_TESTS=1: {err}"),
        };

        let test_date = format!("2099-99-{}", Uuid::new_v4().simple());
        let daily_key = beta_global_daily_redis_key(&test_date);
        let pause_key = format!("fw:global:paused:test:{}", Uuid::new_v4().simple());
        let req1 = Uuid::new_v4();
        let req2 = Uuid::new_v4();
        let guard1 = beta_rollback_guard_redis_key(req1);

        // 1. Reserve 1_500_000 out of 2_000_000 -> remaining 500_000
        let (c1, d1): (i64, String) = redis::Script::new(RESERVE_BETA_CAP_LUA)
            .key(&pause_key)
            .key(&daily_key)
            .arg("1500000")
            .arg("2000000")
            .arg("60")
            .invoke_async(&mut conn)
            .await
            .unwrap();
        assert_eq!(c1, 1);
        assert_eq!(d1, "500000");

        // 2. Reserving another 1_000_000 exceeds global cap -> -2
        let (c2, d2): (i64, String) = redis::Script::new(RESERVE_BETA_CAP_LUA)
            .key(&pause_key)
            .key(&daily_key)
            .arg("1000000")
            .arg("2000000")
            .arg("60")
            .invoke_async(&mut conn)
            .await
            .unwrap();
        assert_eq!(c2, -2);
        assert_eq!(d2, "BETA_GLOBAL_DAILY_CAP_EXCEEDED");

        // 3. Idempotent rollback returns spent amount to 0 once
        let res1 = BetaCapReservation {
            daily_key: daily_key.clone(),
            request_id: req1,
            amount_micro_usdc: MicroUsdc::new(1_500_000),
            remaining_micro_usdc: MicroUsdc::new(500_000),
        };
        let (applied1, upd1) = run_rollback_beta_cap(&mut conn, &res1).await.unwrap();
        assert!(applied1);
        assert_eq!(upd1, MicroUsdc::ZERO);

        let (applied2, upd2) = run_rollback_beta_cap(&mut conn, &res1).await.unwrap();
        assert!(!applied2);
        assert_eq!(upd2, MicroUsdc::ZERO);

        // 4. Pause flag immediately rejects with -1
        let _: () = redis::cmd("SET")
            .arg(&pause_key)
            .arg("1")
            .arg("EX")
            .arg(60)
            .query_async(&mut conn)
            .await
            .unwrap();
        let (c3, d3): (i64, String) = redis::Script::new(RESERVE_BETA_CAP_LUA)
            .key(&pause_key)
            .key(&daily_key)
            .arg("100")
            .arg("2000000")
            .arg("60")
            .invoke_async(&mut conn)
            .await
            .unwrap();
        assert_eq!(c3, -1);
        assert_eq!(d3, "GATEWAY_PAUSED");

        // 5. After pause cleared, req2 succeeds
        let _: () = redis::cmd("DEL")
            .arg(&pause_key)
            .query_async(&mut conn)
            .await
            .unwrap();
        let (c4, d4): (i64, String) = redis::Script::new(RESERVE_BETA_CAP_LUA)
            .key(&pause_key)
            .key(&daily_key)
            .arg("1000000")
            .arg("2000000")
            .arg("60")
            .invoke_async(&mut conn)
            .await
            .unwrap();
        assert_eq!(c4, 1);
        assert_eq!(d4, "1000000");

        let _ = req2;
        let _: () = redis::cmd("DEL")
            .arg(&pause_key)
            .arg(&daily_key)
            .arg(&guard1)
            .query_async(&mut conn)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn lua_scripts_enforce_all_guards_and_idempotent_rollback() {
        let require_redis = std::env::var("PAY402_REQUIRE_REDIS_TESTS").as_deref() == Ok("1");
        let redis_url =
            std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://127.0.0.1:6379".to_owned());

        let client = match redis::Client::open(redis_url.as_str()) {
            Ok(c) => c,
            Err(err) if !require_redis => {
                eprintln!("skipping Redis Lua test (invalid REDIS_URL): {err}");
                return;
            }
            Err(err) => panic!("REDIS_URL invalid while PAY402_REQUIRE_REDIS_TESTS=1: {err}"),
        };

        let mut conn = match ConnectionManager::new(client).await {
            Ok(c) => c,
            Err(err) if !require_redis => {
                eprintln!("skipping Redis Lua test (Redis unreachable): {err}");
                return;
            }
            Err(err) => panic!("Redis unreachable while PAY402_REQUIRE_REDIS_TESTS=1: {err}"),
        };

        let policy_id = Uuid::new_v4();
        let utc_date = "2099-01-01";
        let payer = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
        let req_hash = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let now_ms = 1_900_000_000_000u64;

        let n1 = format!("nonce:fwtest:{}", Uuid::new_v4());
        let n2 = format!("nonce:fwtest:{}", Uuid::new_v4());
        let n3 = format!("nonce:fwtest:{}", Uuid::new_v4());
        let n4 = format!("nonce:fwtest:{}", Uuid::new_v4());
        let n5 = format!("nonce:fwtest:{}", Uuid::new_v4());
        let n6 = format!("nonce:fwtest:{}", Uuid::new_v4());
        let n7 = format!("nonce:fwtest:{}", Uuid::new_v4());

        let req1 = Uuid::new_v4();
        let req2 = Uuid::new_v4();
        let req3 = Uuid::new_v4();
        let req4 = Uuid::new_v4();

        // 1. Reserve #1 succeeds (remaining 2_000_000)
        let r1 = run_reserve_and_check(
            &mut conn,
            ReserveCheckParams {
                policy_id,
                nonce_key: &n1,
                request_hash_hex: req_hash,
                payer_hex: payer,
                price_micro_usdc: MicroUsdc::new(1_000_000),
                daily_limit_micro: MicroUsdc::new(3_000_000),
                max_rpm: 3,
                loop_threshold_10s: 2,
                request_id: req1,
                nonce_ttl_secs: 60,
                utc_date,
                now_ms,
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(r1.daily_remaining_micro, MicroUsdc::new(2_000_000));

        // 2. Nonce replay blocked (409) without bumping spend
        let replay = run_reserve_and_check(
            &mut conn,
            ReserveCheckParams {
                policy_id,
                nonce_key: &n1,
                request_hash_hex: req_hash,
                payer_hex: payer,
                price_micro_usdc: MicroUsdc::new(1_000_000),
                daily_limit_micro: MicroUsdc::new(3_000_000),
                max_rpm: 3,
                loop_threshold_10s: 2,
                request_id: Uuid::new_v4(),
                nonce_ttl_secs: 60,
                utc_date,
                now_ms: now_ms + 100,
            },
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(replay.reason, "NONCE_REPLAY_DETECTED");

        // 3. Reserve #2 with same hash succeeds (loop count hits 2)
        let r2 = run_reserve_and_check(
            &mut conn,
            ReserveCheckParams {
                policy_id,
                nonce_key: &n2,
                request_hash_hex: req_hash,
                payer_hex: payer,
                price_micro_usdc: MicroUsdc::new(1_000_000),
                daily_limit_micro: MicroUsdc::new(3_000_000),
                max_rpm: 3,
                loop_threshold_10s: 2,
                request_id: req2,
                nonce_ttl_secs: 60,
                utc_date,
                now_ms: now_ms + 200,
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(r2.daily_remaining_micro, MicroUsdc::new(1_000_000));

        // 4. Third identical hash within 10s triggers LOOP_DETECTED
        let loop_err = run_reserve_and_check(
            &mut conn,
            ReserveCheckParams {
                policy_id,
                nonce_key: &n3,
                request_hash_hex: req_hash,
                payer_hex: payer,
                price_micro_usdc: MicroUsdc::new(1_000_000),
                daily_limit_micro: MicroUsdc::new(3_000_000),
                max_rpm: 3,
                loop_threshold_10s: 2,
                request_id: req3,
                nonce_ttl_secs: 60,
                utc_date,
                now_ms: now_ms + 300,
            },
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(loop_err.reason, "LOOP_DETECTED");

        // 5. Different hash succeeds (rpm count hits 3, daily hits 3_000_000)
        let other_hash = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let r3 = run_reserve_and_check(
            &mut conn,
            ReserveCheckParams {
                policy_id,
                nonce_key: &n4,
                request_hash_hex: other_hash,
                payer_hex: payer,
                price_micro_usdc: MicroUsdc::new(1_000_000),
                daily_limit_micro: MicroUsdc::new(3_000_000),
                max_rpm: 3,
                loop_threshold_10s: 2,
                request_id: req4,
                nonce_ttl_secs: 60,
                utc_date,
                now_ms: now_ms + 400,
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(r3.daily_remaining_micro, MicroUsdc::ZERO);

        // 6. RPM exceeded
        let rpm_err = run_reserve_and_check(
            &mut conn,
            ReserveCheckParams {
                policy_id,
                nonce_key: &n5,
                request_hash_hex:
                    "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                payer_hex: payer,
                price_micro_usdc: MicroUsdc::new(1_000_000),
                daily_limit_micro: MicroUsdc::new(5_000_000),
                max_rpm: 3,
                loop_threshold_10s: 5,
                request_id: Uuid::new_v4(),
                nonce_ttl_secs: 60,
                utc_date,
                now_ms: now_ms + 500,
            },
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(rpm_err.reason, "RPM_LIMIT_EXCEEDED");

        // 7. Daily limit exceeded (after advancing past 60s RPM window)
        let daily_err = run_reserve_and_check(
            &mut conn,
            ReserveCheckParams {
                policy_id,
                nonce_key: &n6,
                request_hash_hex: other_hash,
                payer_hex: payer,
                price_micro_usdc: MicroUsdc::new(1_000_000),
                daily_limit_micro: MicroUsdc::new(3_000_000),
                max_rpm: 3,
                loop_threshold_10s: 5,
                request_id: Uuid::new_v4(),
                nonce_ttl_secs: 60,
                utc_date,
                now_ms: now_ms + 65_000,
            },
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(daily_err.reason, "DAILY_LIMIT_EXCEEDED");

        // 8. Rollback is idempotent and preserves nonce lock
        let (applied1, updated1) = run_rollback_daily_spend(&mut conn, &r3).await.unwrap();
        assert!(applied1);
        assert_eq!(updated1, MicroUsdc::new(2_000_000));

        let (applied2, updated2) = run_rollback_daily_spend(&mut conn, &r3).await.unwrap();
        assert!(!applied2);
        assert_eq!(updated2, MicroUsdc::new(2_000_000));

        let n4_exists: bool = redis::cmd("EXISTS")
            .arg(&n4)
            .query_async(&mut conn)
            .await
            .unwrap();
        assert!(n4_exists, "rollback MUST NOT unlock nonce");

        // 9. Kill-switch blocks immediately
        let frozen_key = frozen_redis_key(policy_id);
        let _: () = redis::cmd("SET")
            .arg(&frozen_key)
            .arg("1")
            .arg("EX")
            .arg(60)
            .query_async(&mut conn)
            .await
            .unwrap();

        let frozen_err = run_reserve_and_check(
            &mut conn,
            ReserveCheckParams {
                policy_id,
                nonce_key: &n7,
                request_hash_hex: other_hash,
                payer_hex: payer,
                price_micro_usdc: MicroUsdc::new(1_000_000),
                daily_limit_micro: MicroUsdc::new(5_000_000),
                max_rpm: 10,
                loop_threshold_10s: 10,
                request_id: Uuid::new_v4(),
                nonce_ttl_secs: 60,
                utc_date,
                now_ms: now_ms + 70_000,
            },
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(frozen_err.reason, "KILL_SWITCH_ACTIVE");

        // Clean up test keys
        let _: () = redis::cmd("DEL")
            .arg(&frozen_key)
            .arg(rpm_redis_key(policy_id))
            .arg(loop_redis_key(policy_id, req_hash))
            .arg(loop_redis_key(policy_id, other_hash))
            .arg(daily_redis_key(policy_id, utc_date))
            .arg(rollback_guard_redis_key(req4))
            .arg(&n1)
            .arg(&n2)
            .arg(&n3)
            .arg(&n4)
            .arg(&n5)
            .arg(&n6)
            .arg(&n7)
            .query_async(&mut conn)
            .await
            .unwrap();
    }
}
