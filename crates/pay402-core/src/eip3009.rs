use std::fmt;
use std::str::FromStr;

use alloy_primitives::{keccak256, Address, Signature, B256, U256};
use alloy_sol_types::{sol, Eip712Domain, SolStruct, SolValue};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::money::{MicroUsdc, MAX_FEE_BPS};
use crate::protocol::{PaymentProof, PROTOCOL_VERSION};

/// Default EIP-712 domain name matching local `MockUSDC.sol` and Base Mainnet Circle USDC.
/// Note: Base Sepolia official Circle USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`)
/// uses `"USDC"` (version `"2"`).
pub const DEFAULT_USDC_EIP712_NAME: &str = "USD Coin";

/// Default EIP-712 domain version matching Circle FiatTokenV2 and `MockUSDC.sol`.
pub const DEFAULT_USDC_EIP712_VERSION: &str = "2";

/// Minimum seconds remaining before `validBefore` is considered too close to expiry.
pub const MIN_VALID_BEFORE_BUFFER_SECS: u64 = 10;

/// Maximum permitted authorization validity window (`validBefore - validAfter`).
pub const MAX_AUTH_WINDOW_SECS: u64 = 120;

/// Upper bound for canonical low-s secp256k1 signatures (`N / 2`), matching OpenZeppelin `ECDSA.sol`.
const SECP256K1_N_HALF: U256 = U256::from_be_bytes([
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
]);

sol! {
    /// Canonical EIP-3009 `ReceiveWithAuthorization` typed struct.
    #[derive(Debug, PartialEq, Eq)]
    struct ReceiveWithAuthorization {
        address from;
        address to;
        uint256 value;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
    }
}

/// EIP-712 domain configuration for USDC `receiveWithAuthorization`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Eip3009DomainConfig {
    pub name: String,
    pub version: String,
    pub chain_id: u64,
    pub usdc_address: Address,
}

impl Eip3009DomainConfig {
    pub fn to_eip712_domain(&self) -> Eip712Domain {
        Eip712Domain {
            name: Some(self.name.clone().into()),
            version: Some(self.version.clone().into()),
            chain_id: Some(U256::from(self.chain_id)),
            verifying_contract: Some(self.usdc_address),
            salt: None,
        }
    }
}

/// Expected settlement parameters used to validate an incoming `PaymentProof`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpectedAuthorization {
    pub network: String,
    pub splitter: Address,
    pub provider: Address,
    pub amount_micro_usdc: MicroUsdc,
    pub fee_bps: u16,
    pub request_hash: B256,
    pub salt: B256,
}

/// Parsed, low-s validated ECDSA signature components ready for `PaymentSplitter.settle`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct ParsedSignature {
    pub v: u8,
    pub r: B256,
    pub s: B256,
}

impl fmt::Debug for ParsedSignature {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ParsedSignature")
            .field("v", &self.v)
            .field("r", &"[REDACTED]")
            .field("s", &"[REDACTED]")
            .finish()
    }
}

/// Verified EIP-3009 authorization fields guaranteed to match challenge & EIP-712 signature.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedAuthorization {
    pub from: Address,
    pub to: Address,
    pub value: MicroUsdc,
    pub valid_after: u64,
    pub valid_before: u64,
    pub nonce: B256,
    pub signature: ParsedSignature,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum Eip3009Error {
    #[error("unsupported protocol version: {0}")]
    UnsupportedProtocolVersion(String),
    #[error("network mismatch: expected {expected}, got {actual}")]
    NetworkMismatch { expected: String, actual: String },
    #[error("invalid address for field {field}")]
    InvalidAddress { field: &'static str },
    #[error("zero address is not allowed for field {field}")]
    ZeroAddress { field: &'static str },
    #[error("invalid bytes32 hex for field {field}")]
    InvalidBytes32 { field: &'static str },
    #[error("fee_bps {0} exceeds maximum {MAX_FEE_BPS}")]
    FeeBpsExceedsMax(u16),
    #[error("recipient mismatch: expected {expected}, got {actual}")]
    RecipientMismatch { expected: Address, actual: Address },
    #[error("amount mismatch: expected {expected}, got {actual}")]
    AmountMismatch { expected: u64, actual: u64 },
    #[error("bound nonce mismatch")]
    NonceMismatch,
    #[error("authorization not yet valid (validAfter={valid_after}, now={now})")]
    NotYetValid { valid_after: u64, now: u64 },
    #[error("authorization expired or expiring too soon (validBefore={valid_before}, now={now})")]
    ExpiredOrTooSoon { valid_before: u64, now: u64 },
    #[error("authorization window invalid (validAfter={valid_after}, validBefore={valid_before})")]
    InvalidWindow { valid_after: u64, valid_before: u64 },
    #[error("invalid signature format or length")]
    InvalidSignatureFormat,
    #[error("invalid signature recovery id")]
    InvalidRecoveryId,
    #[error("malleable or out-of-range signature scalar")]
    MalleableSignature,
    #[error("signature recovery failed")]
    RecoveryFailed,
    #[error("signer mismatch: expected {expected}, recovered {recovered}")]
    SignerMismatch {
        expected: Address,
        recovered: Address,
    },
}

/// Normalizes a request path (with optional query string) for deterministic hashing.
pub fn normalize_request_path(path_and_query: &str) -> String {
    let (raw_path, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };

    let mut collapsed = String::with_capacity(raw_path.len().max(1));
    let mut prev_slash = false;
    for ch in raw_path.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
            }
            prev_slash = true;
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }

    if !collapsed.starts_with('/') {
        collapsed.insert(0, '/');
    }
    while collapsed.len() > 1 && collapsed.ends_with('/') {
        collapsed.pop();
    }

    match query {
        Some(q) if !q.is_empty() => format!("{collapsed}?{q}"),
        _ => collapsed,
    }
}

/// Computes the canonical SHA-256 request commitment:
/// `SHA256(UPPER(method) || "\n" || normalized_path || "\n" || mcp_tool_or_empty || "\n" || body)`.
pub fn compute_request_hash(method: &str, path: &str, mcp_tool: Option<&str>, body: &[u8]) -> B256 {
    let normalized = normalize_request_path(path);
    let mut hasher = Sha256::new();
    hasher.update(method.trim().to_ascii_uppercase().as_bytes());
    hasher.update(b"\n");
    hasher.update(normalized.as_bytes());
    hasher.update(b"\n");
    hasher.update(mcp_tool.unwrap_or("").as_bytes());
    hasher.update(b"\n");
    hasher.update(body);
    let digest = hasher.finalize();
    B256::from_slice(&digest)
}

/// Returns [`compute_request_hash`] formatted as `0x` + 64 lowercase hex characters.
pub fn compute_request_hash_hex(
    method: &str,
    path: &str,
    mcp_tool: Option<&str>,
    body: &[u8],
) -> String {
    let hash = compute_request_hash(method, path, mcp_tool, body);
    format!("0x{}", hex::encode(hash.as_slice()))
}

/// Returns the canonical 192-byte ABI-encoded preimage matching `PaymentSplitter.computeNonce`.
pub fn encode_nonce_preimage(
    chain_id: u64,
    splitter: Address,
    provider: Address,
    fee_bps: u16,
    request_hash: B256,
    salt: B256,
) -> Vec<u8> {
    (
        U256::from(chain_id),
        splitter,
        provider,
        fee_bps,
        request_hash,
        salt,
    )
        .abi_encode_params()
}

/// Computes the canonical bound EIP-3009 nonce identical to `PaymentSplitter.computeNonce`:
/// `keccak256(abi.encode(uint256(chain_id), address(splitter), address(provider), uint16(fee_bps), bytes32(request_hash), bytes32(salt)))`.
pub fn compute_nonce(
    chain_id: u64,
    splitter: Address,
    provider: Address,
    fee_bps: u16,
    request_hash: B256,
    salt: B256,
) -> B256 {
    let encoded = encode_nonce_preimage(chain_id, splitter, provider, fee_bps, request_hash, salt);
    keccak256(encoded)
}

/// Computes the EIP-712 digest for an EIP-3009 `ReceiveWithAuthorization` struct.
pub fn receive_with_authorization_digest(
    domain: &Eip3009DomainConfig,
    auth: &ReceiveWithAuthorization,
) -> B256 {
    auth.eip712_signing_hash(&domain.to_eip712_domain())
}

/// Parses a 65-byte hex ECDSA signature (`0x` + 130 hex chars), enforcing canonical low-s
/// and normalizing recovery id `v` to `27` or `28`.
pub fn parse_signature_vrs(sig_hex: &str) -> Result<ParsedSignature, Eip3009Error> {
    let stripped = sig_hex
        .strip_prefix("0x")
        .or_else(|| sig_hex.strip_prefix("0X"))
        .unwrap_or(sig_hex);
    if stripped.len() != 130 {
        return Err(Eip3009Error::InvalidSignatureFormat);
    }

    let bytes = hex::decode(stripped).map_err(|_| Eip3009Error::InvalidSignatureFormat)?;
    if bytes.len() != 65 {
        return Err(Eip3009Error::InvalidSignatureFormat);
    }

    let r = B256::from_slice(&bytes[0..32]);
    let s = B256::from_slice(&bytes[32..64]);
    let raw_v = bytes[64];

    let r_u256 = U256::from_be_bytes(r.0);
    let s_u256 = U256::from_be_bytes(s.0);
    if r_u256.is_zero() || s_u256.is_zero() || s_u256 > SECP256K1_N_HALF {
        return Err(Eip3009Error::MalleableSignature);
    }

    let v = match raw_v {
        0 | 27 => 27,
        1 | 28 => 28,
        _ => return Err(Eip3009Error::InvalidRecoveryId),
    };

    Ok(ParsedSignature { v, r, s })
}

/// Verifies an incoming `PaymentProof` against the expected challenge and EIP-712 domain.
///
/// Enforces:
/// 1. `protocol_version == "pay402-v1"` and `network == expected.network`
/// 2. `from != address(0)` and `to == expected.splitter`
/// 3. `value == expected.amount_micro_usdc` (exact)
/// 4. `nonce == compute_nonce(chain_id, splitter, provider, fee_bps, request_hash, salt)`
/// 5. `validAfter <= now`, `validBefore >= now + 10`, `validBefore - validAfter <= 120`
/// 6. Low-s canonical `ecrecover(eip712_digest, sig) == from`
pub fn verify_receive_with_authorization(
    domain: &Eip3009DomainConfig,
    expected: &ExpectedAuthorization,
    proof: &PaymentProof,
    now_unix: u64,
) -> Result<VerifiedAuthorization, Eip3009Error> {
    if proof.protocol_version != PROTOCOL_VERSION {
        return Err(Eip3009Error::UnsupportedProtocolVersion(
            proof.protocol_version.clone(),
        ));
    }
    if proof.network != expected.network {
        return Err(Eip3009Error::NetworkMismatch {
            expected: expected.network.clone(),
            actual: proof.network.clone(),
        });
    }
    if expected.fee_bps > MAX_FEE_BPS {
        return Err(Eip3009Error::FeeBpsExceedsMax(expected.fee_bps));
    }

    let auth = &proof.authorization;
    let from = Address::from_str(&auth.from)
        .map_err(|_| Eip3009Error::InvalidAddress { field: "from" })?;
    if from == Address::ZERO {
        return Err(Eip3009Error::ZeroAddress { field: "from" });
    }

    let to =
        Address::from_str(&auth.to).map_err(|_| Eip3009Error::InvalidAddress { field: "to" })?;
    if to != expected.splitter {
        return Err(Eip3009Error::RecipientMismatch {
            expected: expected.splitter,
            actual: to,
        });
    }

    if auth.value != expected.amount_micro_usdc {
        return Err(Eip3009Error::AmountMismatch {
            expected: expected.amount_micro_usdc.as_u64(),
            actual: auth.value.as_u64(),
        });
    }

    let provided_nonce =
        B256::from_str(&auth.nonce).map_err(|_| Eip3009Error::InvalidBytes32 { field: "nonce" })?;
    let expected_nonce = compute_nonce(
        domain.chain_id,
        expected.splitter,
        expected.provider,
        expected.fee_bps,
        expected.request_hash,
        expected.salt,
    );
    if provided_nonce != expected_nonce {
        return Err(Eip3009Error::NonceMismatch);
    }

    if auth.valid_before <= auth.valid_after {
        return Err(Eip3009Error::InvalidWindow {
            valid_after: auth.valid_after,
            valid_before: auth.valid_before,
        });
    }
    if auth.valid_before - auth.valid_after > MAX_AUTH_WINDOW_SECS {
        return Err(Eip3009Error::InvalidWindow {
            valid_after: auth.valid_after,
            valid_before: auth.valid_before,
        });
    }
    if auth.valid_after > now_unix {
        return Err(Eip3009Error::NotYetValid {
            valid_after: auth.valid_after,
            now: now_unix,
        });
    }
    if auth.valid_before < now_unix.saturating_add(MIN_VALID_BEFORE_BUFFER_SECS) {
        return Err(Eip3009Error::ExpiredOrTooSoon {
            valid_before: auth.valid_before,
            now: now_unix,
        });
    }

    let parsed_sig = parse_signature_vrs(&proof.signature)?;
    let sol_auth = ReceiveWithAuthorization {
        from,
        to,
        value: U256::from(auth.value.as_u64()),
        validAfter: U256::from(auth.valid_after),
        validBefore: U256::from(auth.valid_before),
        nonce: expected_nonce,
    };
    let digest = receive_with_authorization_digest(domain, &sol_auth);
    let sig = Signature::from_scalars_and_parity(parsed_sig.r, parsed_sig.s, parsed_sig.v == 28);
    let recovered = sig
        .recover_address_from_prehash(&digest)
        .map_err(|_| Eip3009Error::RecoveryFailed)?;

    if recovered != from {
        return Err(Eip3009Error::SignerMismatch {
            expected: from,
            recovered,
        });
    }

    Ok(VerifiedAuthorization {
        from,
        to,
        value: auth.value,
        valid_after: auth.valid_after,
        valid_before: auth.valid_before,
        nonce: expected_nonce,
        signature: parsed_sig,
    })
}

#[cfg(test)]
mod tests {
    use alloy::signers::local::PrivateKeySigner;
    use alloy::signers::SignerSync;

    use super::*;
    use crate::protocol::Eip3009Authorization;

    const CANONICAL_NONCE_VECTOR: &str =
        "0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e";
    const SECP256K1_N: U256 = U256::from_be_bytes([
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
        0xfe, 0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36,
        0x41, 0x41,
    ]);
    const TEST_PAYER_PK: &str =
        "0x00000000000000000000000000000000000000000000000000000000000a11ce";

    fn sample_domain() -> Eip3009DomainConfig {
        Eip3009DomainConfig {
            name: DEFAULT_USDC_EIP712_NAME.to_owned(),
            version: DEFAULT_USDC_EIP712_VERSION.to_owned(),
            chain_id: 84_532,
            usdc_address: Address::from_str("0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9")
                .expect("valid usdc"),
        }
    }

    fn sample_expected() -> ExpectedAuthorization {
        ExpectedAuthorization {
            network: "base-sepolia".to_owned(),
            splitter: Address::from_str("0x1111111111111111111111111111111111111111")
                .expect("valid splitter"),
            provider: Address::from_str("0x2222222222222222222222222222222222222222")
                .expect("valid provider"),
            amount_micro_usdc: MicroUsdc::new(1_000_000),
            fee_bps: 150,
            request_hash: compute_request_hash("POST", "/p/demo", None, br#"{"hello":"world"}"#),
            salt: B256::from_str(
                "0x0000000000000000000000000000000000000000000000000000000000000002",
            )
            .expect("valid salt"),
        }
    }

    fn sign_proof(
        signer: &PrivateKeySigner,
        domain: &Eip3009DomainConfig,
        to: Address,
        value: MicroUsdc,
        valid_after: u64,
        valid_before: u64,
        nonce: B256,
    ) -> PaymentProof {
        let sol_auth = ReceiveWithAuthorization {
            from: signer.address(),
            to,
            value: U256::from(value.as_u64()),
            validAfter: U256::from(valid_after),
            validBefore: U256::from(valid_before),
            nonce,
        };
        let digest = receive_with_authorization_digest(domain, &sol_auth);
        let sig = signer.sign_hash_sync(&digest).expect("sign digest");
        let sig_bytes = sig.as_bytes();
        let sig_hex = format!("0x{}", hex::encode(sig_bytes));

        PaymentProof {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            network: "base-sepolia".to_owned(),
            authorization: Eip3009Authorization {
                from: format!("{:#x}", signer.address()),
                to: format!("{to:#x}"),
                value,
                valid_after,
                valid_before,
                nonce: format!("{nonce:#x}"),
            },
            signature: sig_hex,
        }
    }

    #[test]
    fn compute_nonce_matches_phase1_reference_vector() {
        let splitter = Address::from_str("0x1111111111111111111111111111111111111111").unwrap();
        let provider = Address::from_str("0x2222222222222222222222222222222222222222").unwrap();
        let request_hash =
            B256::from_str("0x0000000000000000000000000000000000000000000000000000000000000001")
                .unwrap();
        let salt =
            B256::from_str("0x0000000000000000000000000000000000000000000000000000000000000002")
                .unwrap();

        let preimage = encode_nonce_preimage(84_532, splitter, provider, 150, request_hash, salt);
        assert_eq!(preimage.len(), 192, "ABI encoding must be 6 * 32 bytes");

        let nonce = compute_nonce(84_532, splitter, provider, 150, request_hash, salt);
        assert_eq!(format!("{nonce:#x}"), CANONICAL_NONCE_VECTOR);
    }

    #[test]
    fn compute_request_hash_normalizes_and_detects_single_byte_change() {
        let h1 = compute_request_hash("post", "//p/demo/", None, br#"{"payload":"original"}"#);
        let h2 = compute_request_hash("POST", "/p/demo", None, br#"{"payload":"original"}"#);
        assert_eq!(h1, h2);

        let h3 = compute_request_hash("POST", "/p/demo", None, br#"{"payload":"origina1"}"#);
        assert_ne!(h1, h3);

        let h_mcp_1 = compute_request_hash("POST", "/mcp/demo", Some("tool_a"), b"{}");
        let h_mcp_2 = compute_request_hash("POST", "/mcp/demo", Some("tool_b"), b"{}");
        assert_ne!(h_mcp_1, h_mcp_2);

        let hex_hash =
            compute_request_hash_hex("POST", "/p/demo", None, br#"{"payload":"original"}"#);
        assert_eq!(hex_hash.len(), 66);
        assert!(hex_hash.starts_with("0x"));
    }

    #[test]
    fn verify_valid_eip712_signature_succeeds() {
        let signer = PrivateKeySigner::from_str(TEST_PAYER_PK).unwrap();
        let domain = sample_domain();
        let expected = sample_expected();
        let now = 1_700_000_000u64;
        let nonce = compute_nonce(
            domain.chain_id,
            expected.splitter,
            expected.provider,
            expected.fee_bps,
            expected.request_hash,
            expected.salt,
        );

        let proof = sign_proof(
            &signer,
            &domain,
            expected.splitter,
            expected.amount_micro_usdc,
            now - 10,
            now + 60,
            nonce,
        );

        let verified =
            verify_receive_with_authorization(&domain, &expected, &proof, now).expect("valid");
        assert_eq!(verified.from, signer.address());
        assert_eq!(verified.to, expected.splitter);
        assert_eq!(verified.value, expected.amount_micro_usdc);
        assert_eq!(verified.nonce, nonce);
    }

    #[test]
    fn verify_rejects_wrong_value() {
        let signer = PrivateKeySigner::from_str(TEST_PAYER_PK).unwrap();
        let domain = sample_domain();
        let expected = sample_expected();
        let now = 1_700_000_000u64;
        let nonce = compute_nonce(
            domain.chain_id,
            expected.splitter,
            expected.provider,
            expected.fee_bps,
            expected.request_hash,
            expected.salt,
        );

        let proof = sign_proof(
            &signer,
            &domain,
            expected.splitter,
            MicroUsdc::new(999_999),
            now - 10,
            now + 60,
            nonce,
        );
        let err = verify_receive_with_authorization(&domain, &expected, &proof, now).unwrap_err();
        assert_eq!(
            err,
            Eip3009Error::AmountMismatch {
                expected: 1_000_000,
                actual: 999_999,
            }
        );
    }

    #[test]
    fn verify_rejects_wrong_recipient() {
        let signer = PrivateKeySigner::from_str(TEST_PAYER_PK).unwrap();
        let domain = sample_domain();
        let expected = sample_expected();
        let now = 1_700_000_000u64;
        let attacker = Address::from_str("0x9999999999999999999999999999999999999999").unwrap();
        let nonce = compute_nonce(
            domain.chain_id,
            expected.splitter,
            expected.provider,
            expected.fee_bps,
            expected.request_hash,
            expected.salt,
        );

        let proof = sign_proof(
            &signer,
            &domain,
            attacker,
            expected.amount_micro_usdc,
            now - 10,
            now + 60,
            nonce,
        );
        let err = verify_receive_with_authorization(&domain, &expected, &proof, now).unwrap_err();
        assert_eq!(
            err,
            Eip3009Error::RecipientMismatch {
                expected: expected.splitter,
                actual: attacker,
            }
        );
    }

    #[test]
    fn verify_rejects_expired_not_yet_valid_and_oversized_window() {
        let signer = PrivateKeySigner::from_str(TEST_PAYER_PK).unwrap();
        let domain = sample_domain();
        let expected = sample_expected();
        let now = 1_700_000_000u64;
        let nonce = compute_nonce(
            domain.chain_id,
            expected.splitter,
            expected.provider,
            expected.fee_bps,
            expected.request_hash,
            expected.salt,
        );

        // Expires within 10s buffer
        let expired = sign_proof(
            &signer,
            &domain,
            expected.splitter,
            expected.amount_micro_usdc,
            now - 30,
            now + 5,
            nonce,
        );
        assert!(matches!(
            verify_receive_with_authorization(&domain, &expected, &expired, now),
            Err(Eip3009Error::ExpiredOrTooSoon { .. })
        ));

        // validAfter in future
        let future = sign_proof(
            &signer,
            &domain,
            expected.splitter,
            expected.amount_micro_usdc,
            now + 10,
            now + 60,
            nonce,
        );
        assert!(matches!(
            verify_receive_with_authorization(&domain, &expected, &future, now),
            Err(Eip3009Error::NotYetValid { .. })
        ));

        // Window > 120 seconds
        let wide = sign_proof(
            &signer,
            &domain,
            expected.splitter,
            expected.amount_micro_usdc,
            now - 1,
            now + 120,
            nonce,
        );
        assert!(matches!(
            verify_receive_with_authorization(&domain, &expected, &wide, now),
            Err(Eip3009Error::InvalidWindow { .. })
        ));
    }

    #[test]
    fn verify_rejects_modified_body_request_hash() {
        let signer = PrivateKeySigner::from_str(TEST_PAYER_PK).unwrap();
        let domain = sample_domain();
        let expected = sample_expected();
        let now = 1_700_000_000u64;
        let nonce = compute_nonce(
            domain.chain_id,
            expected.splitter,
            expected.provider,
            expected.fee_bps,
            expected.request_hash,
            expected.salt,
        );

        let proof = sign_proof(
            &signer,
            &domain,
            expected.splitter,
            expected.amount_micro_usdc,
            now - 10,
            now + 60,
            nonce,
        );

        let mut tampered_expected = expected.clone();
        tampered_expected.request_hash =
            compute_request_hash("POST", "/p/demo", None, br#"{"hello":"wor1d"}"#);

        let err = verify_receive_with_authorization(&domain, &tampered_expected, &proof, now)
            .unwrap_err();
        assert_eq!(err, Eip3009Error::NonceMismatch);
    }

    #[test]
    fn verify_rejects_malleable_high_s_signature() {
        let signer = PrivateKeySigner::from_str(TEST_PAYER_PK).unwrap();
        let domain = sample_domain();
        let expected = sample_expected();
        let now = 1_700_000_000u64;
        let nonce = compute_nonce(
            domain.chain_id,
            expected.splitter,
            expected.provider,
            expected.fee_bps,
            expected.request_hash,
            expected.salt,
        );

        let mut proof = sign_proof(
            &signer,
            &domain,
            expected.splitter,
            expected.amount_micro_usdc,
            now - 10,
            now + 60,
            nonce,
        );

        let mut raw = hex::decode(proof.signature.strip_prefix("0x").unwrap()).unwrap();
        let s_low = U256::from_be_slice(&raw[32..64]);
        let s_high = SECP256K1_N - s_low;
        raw[32..64].copy_from_slice(&s_high.to_be_bytes::<32>());
        raw[64] = if raw[64] == 27 || raw[64] == 0 {
            28
        } else {
            27
        };
        proof.signature = format!("0x{}", hex::encode(raw));

        let err = verify_receive_with_authorization(&domain, &expected, &proof, now).unwrap_err();
        assert_eq!(err, Eip3009Error::MalleableSignature);
    }

    #[test]
    fn base_sepolia_circle_usdc_domain_separator_matches_onchain() {
        let domain = Eip3009DomainConfig {
            name: "USDC".to_owned(),
            version: "2".to_owned(),
            chain_id: 84_532,
            usdc_address: Address::from_str("0x036CbD53842c5426634e7929541eC2318f3dCF7e").unwrap(),
        };
        let expected =
            B256::from_str("0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818")
                .unwrap();
        assert_eq!(domain.to_eip712_domain().separator(), expected);
    }
}
