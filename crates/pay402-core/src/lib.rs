pub mod eip3009;
pub mod mcp;
pub mod money;
pub mod protocol;

pub use eip3009::{
    compute_nonce, compute_request_hash, compute_request_hash_hex, encode_nonce_preimage,
    normalize_request_path, parse_signature_vrs, receive_with_authorization_digest,
    verify_receive_with_authorization, Eip3009DomainConfig, Eip3009Error, ExpectedAuthorization,
    ParsedSignature, ReceiveWithAuthorization, VerifiedAuthorization, DEFAULT_USDC_EIP712_NAME,
    DEFAULT_USDC_EIP712_VERSION, MAX_AUTH_WINDOW_SECS, MIN_VALID_BEFORE_BUFFER_SECS,
};
pub use mcp::{classify_mcp_payload, McpParseError, McpRequestKind};
pub use money::{MicroUsdc, MoneyError, MAX_FEE_BPS, MICRO_USDC_PER_USDC};
pub use protocol::{
    decode_base64_json, encode_base64_json, Eip3009Authorization, ErrorCode, ErrorEnvelope,
    PaymentProof, PaymentRequiredChallenge, PaymentResponseHeader, ProtocolError, SettlementEvent,
    SettlementStatus, HEADER_AGENT_POLICY_KEY, HEADER_FIREWALL_DAILY_REMAINING, HEADER_PAYMENT,
    HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, MAX_PAYMENT_HEADER_BYTES, PROTOCOL_VERSION,
};
