use std::fmt;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use crate::money::MicroUsdc;

/// Current Pay402 wire protocol version.
pub const PROTOCOL_VERSION: &str = "pay402-v1";

/// Maximum permitted size for Base64-encoded payment headers (16 KiB).
pub const MAX_PAYMENT_HEADER_BYTES: usize = 16 * 1024;

/// Standard Pay402 HTTP header names.
pub const HEADER_PAYMENT_REQUIRED: &str = "X-PAYMENT-REQUIRED";
pub const HEADER_PAYMENT: &str = "X-PAYMENT";
pub const HEADER_PAYMENT_RESPONSE: &str = "X-PAYMENT-RESPONSE";
pub const HEADER_AGENT_POLICY_KEY: &str = "X-AGENT-POLICY-KEY";
pub const HEADER_FIREWALL_DAILY_REMAINING: &str = "X-FIREWALL-DAILY-REMAINING";

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("payment payload size {size} bytes exceeds limit of {max} bytes")]
    PayloadTooLarge { size: usize, max: usize },
    #[error("invalid base64 encoding: {0}")]
    InvalidBase64(#[from] base64::DecodeError),
    #[error("invalid JSON payload: {0}")]
    InvalidJson(#[from] serde_json::Error),
}

/// Challenge returned by proxy with HTTP `402 Payment Required`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequiredChallenge {
    pub protocol_version: String,
    pub request_id: Uuid,
    pub network: String,
    pub chain_id: u64,
    pub asset: String,
    pub pay_to: String,
    pub provider: String,
    pub amount_micro_usdc: MicroUsdc,
    pub fee_micro_usdc: MicroUsdc,
    pub fee_bps: u16,
    pub request_hash: String,
    pub salt: String,
    pub nonce: String,
    pub valid_before: u64,
    pub resource: String,
    pub eip712_name: String,
    pub eip712_version: String,
}

/// EIP-3009 `receiveWithAuthorization` parameters signed by the agent wallet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Eip3009Authorization {
    pub from: String,
    pub to: String,
    pub value: MicroUsdc,
    pub valid_after: u64,
    pub valid_before: u64,
    pub nonce: String,
}

/// Proof carried in `X-PAYMENT` header.
///
/// Custom `Debug` implementation redacts `signature` so raw payment proofs are never logged.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentProof {
    pub protocol_version: String,
    pub network: String,
    pub authorization: Eip3009Authorization,
    pub signature: String,
}

impl fmt::Debug for PaymentProof {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PaymentProof")
            .field("protocol_version", &self.protocol_version)
            .field("network", &self.network)
            .field("authorization", &self.authorization)
            .field("signature", &"[REDACTED]")
            .finish()
    }
}

/// Ledger and response lifecycle states.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettlementStatus {
    Challenged,
    Reserved,
    Queued,
    AbortedUpstreamFail,
    Settling,
    Settled,
    SettleFailedRetrying,
    ManualReview,
    BlockedFirewall,
}

/// Confirmation returned in `X-PAYMENT-RESPONSE` header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentResponseHeader {
    pub request_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_id: Option<Uuid>,
    pub status: SettlementStatus,
    pub tx_hash: Option<String>,
    pub network: String,
    pub payer: String,
    pub amount_micro_usdc: MicroUsdc,
    pub fee_micro_usdc: MicroUsdc,
}

/// Canonical error codes emitted by Pay402 services.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    PaymentRequired,
    PaymentInvalidProof,
    InvalidPaymentHeader,
    PayloadTooLarge,
    UnauthorizedPolicy,
    PolicyFrozen,
    RouteNotAllowed,
    RouteNotFound,
    AmountExceedsLimit,
    DailyBudgetExceeded,
    RateLimitExceeded,
    LoopDetected,
    FirewallPolicyBlocked,
    FirewallLoopDetected,
    FirewallRpmExceeded,
    NonceReplayed,
    NonceReplayDetected,
    McpBatchUnsupported,
    McpInvalidRequest,
    UpstreamBlockedSsrf,
    UpstreamBadResponse,
    UpstreamTimeout,
    UpstreamError,
    ServiceUnavailable,
    InternalError,
    BetaCapExceeded,
    GatewayPaused,
}

/// Standard JSON error envelope returned by Pay402 endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorEnvelope {
    pub error_code: ErrorCode,
    pub message: String,
    pub request_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Event handed off from the data plane to the isolated settler worker.
///
/// Custom `Debug` implementation redacts `signature`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettlementEvent {
    pub event_id: Uuid,
    pub ledger_id: Uuid,
    pub request_id: Uuid,
    pub route_id: Uuid,
    pub policy_id: Option<Uuid>,
    pub network: String,
    pub provider_wallet: String,
    pub fee_bps: u16,
    pub salt: String,
    pub authorization: Eip3009Authorization,
    pub signature: String,
    pub amount_micro_usdc: MicroUsdc,
    pub fee_micro_usdc: MicroUsdc,
    pub request_hash: String,
    pub created_at: DateTime<Utc>,
}

impl fmt::Debug for SettlementEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettlementEvent")
            .field("event_id", &self.event_id)
            .field("ledger_id", &self.ledger_id)
            .field("request_id", &self.request_id)
            .field("route_id", &self.route_id)
            .field("policy_id", &self.policy_id)
            .field("network", &self.network)
            .field("provider_wallet", &self.provider_wallet)
            .field("fee_bps", &self.fee_bps)
            .field("salt", &self.salt)
            .field("authorization", &self.authorization)
            .field("signature", &"[REDACTED]")
            .field("amount_micro_usdc", &self.amount_micro_usdc)
            .field("fee_micro_usdc", &self.fee_micro_usdc)
            .field("request_hash", &self.request_hash)
            .field("created_at", &self.created_at)
            .finish()
    }
}

/// Serializes `value` as JSON and encodes it with standard Base64.
/// Rejects encoded payloads larger than [`MAX_PAYMENT_HEADER_BYTES`].
pub fn encode_base64_json<T: Serialize>(value: &T) -> Result<String, ProtocolError> {
    let json = serde_json::to_vec(value)?;
    let encoded = BASE64_STANDARD.encode(&json);
    if encoded.len() > MAX_PAYMENT_HEADER_BYTES {
        return Err(ProtocolError::PayloadTooLarge {
            size: encoded.len(),
            max: MAX_PAYMENT_HEADER_BYTES,
        });
    }
    Ok(encoded)
}

/// Decodes a standard Base64 string and deserializes the JSON payload.
/// Rejects inputs exceeding [`MAX_PAYMENT_HEADER_BYTES`] both before and after decoding.
pub fn decode_base64_json<T: DeserializeOwned>(encoded: &str) -> Result<T, ProtocolError> {
    if encoded.len() > MAX_PAYMENT_HEADER_BYTES {
        return Err(ProtocolError::PayloadTooLarge {
            size: encoded.len(),
            max: MAX_PAYMENT_HEADER_BYTES,
        });
    }
    let decoded = BASE64_STANDARD.decode(encoded)?;
    if decoded.len() > MAX_PAYMENT_HEADER_BYTES {
        return Err(ProtocolError::PayloadTooLarge {
            size: decoded.len(),
            max: MAX_PAYMENT_HEADER_BYTES,
        });
    }
    Ok(serde_json::from_slice(&decoded)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_auth() -> Eip3009Authorization {
        Eip3009Authorization {
            from: "0x1111111111111111111111111111111111111111".to_owned(),
            to: "0x2222222222222222222222222222222222222222".to_owned(),
            value: MicroUsdc::new(100_000),
            valid_after: 0,
            valid_before: 1_900_000_000,
            nonce: format!("0x{}", "ab".repeat(32)),
        }
    }

    #[test]
    fn base64_json_round_trip_and_camel_case() {
        let challenge = PaymentRequiredChallenge {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            request_id: Uuid::nil(),
            network: "base-sepolia".to_owned(),
            chain_id: 84_532,
            asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e".to_owned(),
            pay_to: "0x2222222222222222222222222222222222222222".to_owned(),
            provider: "0x3333333333333333333333333333333333333333".to_owned(),
            amount_micro_usdc: MicroUsdc::new(100_000),
            fee_micro_usdc: MicroUsdc::new(1_500),
            fee_bps: 150,
            request_hash: format!("0x{}", "cd".repeat(32)),
            salt: format!("0x{}", "01".repeat(32)),
            nonce: format!("0x{}", "02".repeat(32)),
            valid_before: 1_900_000_000,
            resource: "/v1/data".to_owned(),
            eip712_name: "USD Coin".to_owned(),
            eip712_version: "2".to_owned(),
        };

        let raw_json = serde_json::to_value(&challenge).expect("to_value");
        assert!(raw_json.get("protocolVersion").is_some());
        assert!(raw_json.get("chainId").is_some());
        assert!(raw_json.get("amountMicroUsdc").is_some());
        assert!(raw_json.get("feeMicroUsdc").is_some());
        assert!(raw_json.get("requestHash").is_some());
        assert!(raw_json.get("eip712Name").is_some());
        assert!(raw_json.get("protocol_version").is_none());

        let encoded = encode_base64_json(&challenge).expect("encode");
        let decoded: PaymentRequiredChallenge = decode_base64_json(&encoded).expect("decode");
        assert_eq!(decoded, challenge);
    }

    #[test]
    fn decode_rejects_oversized_header_before_decoding() {
        let oversized = "!".repeat(MAX_PAYMENT_HEADER_BYTES + 1);
        let err = decode_base64_json::<serde_json::Value>(&oversized).unwrap_err();
        assert!(matches!(
            err,
            ProtocolError::PayloadTooLarge { size, max }
                if size == MAX_PAYMENT_HEADER_BYTES + 1 && max == MAX_PAYMENT_HEADER_BYTES
        ));
    }

    #[test]
    fn encode_rejects_oversized_payload() {
        let big = serde_json::json!({ "blob": "a".repeat(MAX_PAYMENT_HEADER_BYTES) });
        let err = encode_base64_json(&big).unwrap_err();
        assert!(matches!(err, ProtocolError::PayloadTooLarge { .. }));
    }

    #[test]
    fn exact_boundary_encoded_header_accepted() {
        let raw_len = (MAX_PAYMENT_HEADER_BYTES / 4) * 3;
        let json_str = format!("\"{}\"", "x".repeat(raw_len - 2));
        assert_eq!(json_str.len(), raw_len);
        let encoded = BASE64_STANDARD.encode(json_str.as_bytes());
        assert_eq!(encoded.len(), MAX_PAYMENT_HEADER_BYTES);

        let decoded: String = decode_base64_json(&encoded).expect("boundary should succeed");
        assert_eq!(decoded.len(), raw_len - 2);
    }

    #[test]
    fn error_code_and_status_serialization() {
        let envelope = ErrorEnvelope {
            error_code: ErrorCode::McpBatchUnsupported,
            message: "batch arrays are rejected".to_owned(),
            request_id: Some(Uuid::nil()),
            reason: None,
        };
        let val = serde_json::to_value(&envelope).expect("to_value");
        assert_eq!(val["errorCode"], "MCP_BATCH_UNSUPPORTED");
        assert!(val.get("requestId").is_some());
        assert!(val.get("reason").is_none());

        let invalid = ErrorEnvelope {
            error_code: ErrorCode::PaymentInvalidProof,
            message: "bad sig".to_owned(),
            request_id: None,
            reason: None,
        };
        assert_eq!(
            serde_json::to_value(&invalid).expect("to_value")["errorCode"],
            "PAYMENT_INVALID_PROOF"
        );

        let replay = ErrorEnvelope {
            error_code: ErrorCode::NonceReplayDetected,
            message: "replay".to_owned(),
            request_id: None,
            reason: None,
        };
        assert_eq!(
            serde_json::to_value(&replay).expect("to_value")["errorCode"],
            "NONCE_REPLAY_DETECTED"
        );

        let fw_blocked = ErrorEnvelope {
            error_code: ErrorCode::FirewallPolicyBlocked,
            message: "daily limit exceeded".to_owned(),
            request_id: Some(Uuid::nil()),
            reason: Some("DAILY_LIMIT_EXCEEDED".to_owned()),
        };
        let fw_val = serde_json::to_value(&fw_blocked).expect("to_value");
        assert_eq!(fw_val["errorCode"], "FIREWALL_POLICY_BLOCKED");
        assert_eq!(fw_val["reason"], "DAILY_LIMIT_EXCEEDED");

        let fw_loop = ErrorEnvelope {
            error_code: ErrorCode::FirewallLoopDetected,
            message: "loop".to_owned(),
            request_id: None,
            reason: Some("LOOP_DETECTED".to_owned()),
        };
        assert_eq!(
            serde_json::to_value(&fw_loop).expect("to_value")["errorCode"],
            "FIREWALL_LOOP_DETECTED"
        );

        let fw_rpm = ErrorEnvelope {
            error_code: ErrorCode::FirewallRpmExceeded,
            message: "rpm".to_owned(),
            request_id: None,
            reason: Some("RPM_LIMIT_EXCEEDED".to_owned()),
        };
        assert_eq!(
            serde_json::to_value(&fw_rpm).expect("to_value")["errorCode"],
            "FIREWALL_RPM_EXCEEDED"
        );

        let resp = PaymentResponseHeader {
            request_id: Uuid::nil(),
            ledger_id: Some(Uuid::nil()),
            status: SettlementStatus::Queued,
            tx_hash: None,
            network: "base-sepolia".to_owned(),
            payer: "0x1111111111111111111111111111111111111111".to_owned(),
            amount_micro_usdc: MicroUsdc::new(100_000),
            fee_micro_usdc: MicroUsdc::new(1_500),
        };
        let resp_val = serde_json::to_value(&resp).expect("to_value");
        assert_eq!(resp_val["status"], "queued");
        assert!(resp_val.get("ledgerId").is_some());

        let beta_cap = ErrorEnvelope {
            error_code: ErrorCode::BetaCapExceeded,
            message: "beta cap".to_owned(),
            request_id: None,
            reason: Some("BETA_MAX_PER_TX_EXCEEDED".to_owned()),
        };
        assert_eq!(
            serde_json::to_value(&beta_cap).expect("to_value")["errorCode"],
            "BETA_CAP_EXCEEDED"
        );

        let paused = ErrorEnvelope {
            error_code: ErrorCode::GatewayPaused,
            message: "paused".to_owned(),
            request_id: None,
            reason: Some("GATEWAY_PAUSED".to_owned()),
        };
        assert_eq!(
            serde_json::to_value(&paused).expect("to_value")["errorCode"],
            "GATEWAY_PAUSED"
        );
    }

    #[test]
    fn sensitive_signatures_redacted_in_debug() {
        let secret_sig = "0xdeadbeefsupersecretsignature";
        let proof = PaymentProof {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            network: "base-sepolia".to_owned(),
            authorization: sample_auth(),
            signature: secret_sig.to_owned(),
        };
        let proof_dbg = format!("{proof:?}");
        assert!(!proof_dbg.contains(secret_sig));
        assert!(proof_dbg.contains("[REDACTED]"));

        let event = SettlementEvent {
            event_id: Uuid::nil(),
            ledger_id: Uuid::nil(),
            request_id: Uuid::nil(),
            route_id: Uuid::nil(),
            policy_id: None,
            network: "base-sepolia".to_owned(),
            provider_wallet: "0x3333333333333333333333333333333333333333".to_owned(),
            fee_bps: 150,
            salt: format!("0x{}", "01".repeat(32)),
            authorization: sample_auth(),
            signature: secret_sig.to_owned(),
            amount_micro_usdc: MicroUsdc::new(100_000),
            fee_micro_usdc: MicroUsdc::new(1_500),
            request_hash: format!("0x{}", "ef".repeat(32)),
            created_at: Utc::now(),
        };
        let event_dbg = format!("{event:?}");
        assert!(!event_dbg.contains(secret_sig));
        assert!(event_dbg.contains("[REDACTED]"));
    }
}
