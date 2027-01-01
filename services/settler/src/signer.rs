use std::fmt;
use std::str::FromStr;
use std::time::Duration;

use alloy::consensus::SignableTransaction;
use alloy::network::{EthereumWallet, TxSigner};
use alloy::signers as alloy_signer;
use alloy::signers::local::PrivateKeySigner;
use alloy::signers::{sign_transaction_with_chain_id, Signer};
use alloy_primitives::{keccak256, Address, ChainId, Signature, B256, U256};
use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use chrono::Utc;
use hmac::{Hmac, Mac};
use k256::ecdsa::VerifyingKey;
use k256::pkcs8::DecodePublicKey;
use reqwest::header::{CONTENT_TYPE, HOST};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use thiserror::Error;
use url::Url;

type HmacSha256 = Hmac<Sha256>;

/// secp256k1 curve order `N`.
const SECP256K1_N: U256 = U256::from_be_bytes([
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
    0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x41,
]);

/// Upper bound for canonical EIP-2 low-s secp256k1 signatures (`N / 2`).
const SECP256K1_N_HALF: U256 = U256::from_be_bytes([
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
]);

#[derive(Debug, Error)]
pub enum SignerError {
    #[error("invalid relayer private key configuration")]
    InvalidPrivateKey,
    #[error("invalid AWS KMS endpoint URL: {0}")]
    InvalidEndpointUrl(String),
    #[error("failed building KMS HTTP client: {0}")]
    HttpClient(String),
    #[error("AWS KMS request failed: {0}")]
    KmsRequest(String),
    #[error("AWS KMS returned malformed response: {0}")]
    KmsResponse(String),
    #[error("invalid SPKI secp256k1 public key DER: {0}")]
    InvalidPublicKeyDer(String),
    #[error("invalid ASN.1 DER ECDSA signature: {0}")]
    InvalidSignatureDer(String),
    #[error("unable to derive recovery id matching KMS EVM address")]
    RecoveryIdNotFound,
}

/// Signer abstraction allowing drop-in replacement with AWS KMS in production.
pub trait SettlementSigner: Send + Sync {
    fn address(&self) -> Address;
    fn ethereum_wallet(&self) -> EthereumWallet;
}

/// Runtime signer enum supporting both local dev keys and AWS KMS.
#[derive(Clone, Debug)]
pub enum RelayerSigner {
    Local(LocalPrivateKeySigner),
    AwsKms(AwsKmsSigner),
}

impl SettlementSigner for RelayerSigner {
    fn address(&self) -> Address {
        match self {
            Self::Local(s) => SettlementSigner::address(s),
            Self::AwsKms(s) => SettlementSigner::address(s),
        }
    }

    fn ethereum_wallet(&self) -> EthereumWallet {
        match self {
            Self::Local(s) => s.ethereum_wallet(),
            Self::AwsKms(s) => s.ethereum_wallet(),
        }
    }
}

/// Local private key signer for local Anvil development and integration testing ONLY.
#[derive(Clone)]
pub struct LocalPrivateKeySigner {
    signer: PrivateKeySigner,
}

impl fmt::Debug for LocalPrivateKeySigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalPrivateKeySigner")
            .field("address", &self.signer.address())
            .field("key", &"[REDACTED]")
            .finish()
    }
}

impl LocalPrivateKeySigner {
    pub fn from_hex(private_key_hex: &str, chain_id: u64) -> Result<Self, SignerError> {
        let trimmed = private_key_hex.trim();
        let signer = PrivateKeySigner::from_str(trimmed)
            .map_err(|_| SignerError::InvalidPrivateKey)?
            .with_chain_id(Some(chain_id));
        Ok(Self { signer })
    }
}

impl SettlementSigner for LocalPrivateKeySigner {
    fn address(&self) -> Address {
        self.signer.address()
    }

    fn ethereum_wallet(&self) -> EthereumWallet {
        EthereumWallet::from(self.signer.clone())
    }
}

/// Configuration for [`AwsKmsSigner`]. Secrets are strictly redacted in `Debug`.
#[derive(Clone)]
pub struct AwsKmsConfig {
    pub key_id: String,
    pub region: String,
    pub endpoint_url: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
}

impl fmt::Debug for AwsKmsConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AwsKmsConfig")
            .field("key_id", &self.key_id)
            .field("region", &self.region)
            .field("endpoint_url", &self.endpoint_url)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field(
                "session_token",
                &self.session_token.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct KmsGetPublicKeyResponse {
    public_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct KmsSignResponse {
    signature: String,
}

/// Production AWS KMS secp256k1 signer using lightweight AWS SigV4 HTTP calls.
/// Supports custom `AWS_KMS_ENDPOINT_URL` for local mock KMS testing.
#[derive(Clone)]
pub struct AwsKmsSigner {
    cfg: AwsKmsConfig,
    endpoint: Url,
    http: reqwest::Client,
    address: Address,
    chain_id: Option<ChainId>,
}

impl fmt::Debug for AwsKmsSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AwsKmsSigner")
            .field("address", &self.address)
            .field("chain_id", &self.chain_id)
            .field("cfg", &self.cfg)
            .finish()
    }
}

impl AwsKmsSigner {
    /// Initializes `AwsKmsSigner` by fetching the KMS SPKI secp256k1 public key
    /// and deriving the corresponding EVM address.
    pub async fn new(cfg: AwsKmsConfig, chain_id: u64) -> Result<Self, SignerError> {
        let endpoint = Url::parse(&cfg.endpoint_url)
            .map_err(|e| SignerError::InvalidEndpointUrl(e.to_string()))?;
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| SignerError::HttpClient(e.to_string()))?;

        let payload = json!({ "KeyId": cfg.key_id }).to_string();
        let body = send_kms_request(
            &http,
            &endpoint,
            &cfg,
            "TrentService.GetPublicKey",
            &payload,
        )
        .await?;
        let parsed: KmsGetPublicKeyResponse = serde_json::from_slice(&body)
            .map_err(|e| SignerError::KmsResponse(format!("GetPublicKey JSON: {e}")))?;
        let spki_der = BASE64_STANDARD
            .decode(parsed.public_key.trim())
            .map_err(|e| SignerError::KmsResponse(format!("GetPublicKey base64: {e}")))?;
        let address = evm_address_from_spki_der(&spki_der)?;

        Ok(Self {
            cfg,
            endpoint,
            http,
            address,
            chain_id: Some(chain_id),
        })
    }

    pub async fn sign_digest(&self, digest: &B256) -> Result<Signature, SignerError> {
        let payload = json!({
            "KeyId": self.cfg.key_id,
            "Message": BASE64_STANDARD.encode(digest.as_slice()),
            "MessageType": "DIGEST",
            "SigningAlgorithm": "ECDSA_SHA_256",
        })
        .to_string();

        let body = send_kms_request(
            &self.http,
            &self.endpoint,
            &self.cfg,
            "TrentService.Sign",
            &payload,
        )
        .await?;
        let parsed: KmsSignResponse = serde_json::from_slice(&body)
            .map_err(|e| SignerError::KmsResponse(format!("Sign JSON: {e}")))?;
        let der_bytes = BASE64_STANDARD
            .decode(parsed.signature.trim())
            .map_err(|e| SignerError::KmsResponse(format!("Sign base64: {e}")))?;

        let (r, s) = decode_der_signature_low_s(&der_bytes)?;
        let y_parity = recover_parity_for_address(digest, r, s, self.address)?;
        Ok(Signature::from_scalars_and_parity(
            B256::from(r.to_be_bytes::<32>()),
            B256::from(s.to_be_bytes::<32>()),
            y_parity,
        ))
    }
}

impl SettlementSigner for AwsKmsSigner {
    fn address(&self) -> Address {
        self.address
    }

    fn ethereum_wallet(&self) -> EthereumWallet {
        EthereumWallet::from(self.clone())
    }
}

#[async_trait]
impl Signer<Signature> for AwsKmsSigner {
    async fn sign_hash(&self, hash: &B256) -> alloy::signers::Result<Signature> {
        self.sign_digest(hash)
            .await
            .map_err(alloy::signers::Error::other)
    }

    fn address(&self) -> Address {
        self.address
    }

    fn chain_id(&self) -> Option<ChainId> {
        self.chain_id
    }

    fn set_chain_id(&mut self, chain_id: Option<ChainId>) {
        self.chain_id = chain_id;
    }
}

#[async_trait]
impl TxSigner<Signature> for AwsKmsSigner {
    fn address(&self) -> Address {
        self.address
    }

    async fn sign_transaction(
        &self,
        tx: &mut dyn SignableTransaction<Signature>,
    ) -> alloy::signers::Result<Signature> {
        sign_transaction_with_chain_id!(self, tx, self.sign_hash(&tx.signature_hash()).await)
    }
}

/// Parses a DER-encoded X.509 SubjectPublicKeyInfo (SPKI) secp256k1 public key
/// and returns its canonical Ethereum address (`keccak256(pubkey_xy)[12..]`).
pub fn evm_address_from_spki_der(spki_der: &[u8]) -> Result<Address, SignerError> {
    let vk = VerifyingKey::from_public_key_der(spki_der)
        .map_err(|e| SignerError::InvalidPublicKeyDer(e.to_string()))?;
    let uncompressed = vk.to_encoded_point(false);
    let bytes = uncompressed.as_bytes();
    if bytes.len() != 65 || bytes[0] != 0x04 {
        return Err(SignerError::InvalidPublicKeyDer(
            "expected 65-byte uncompressed secp256k1 point".to_owned(),
        ));
    }
    let hash = keccak256(&bytes[1..]);
    Ok(Address::from_slice(&hash[12..]))
}

/// Parses an ASN.1 DER ECDSA `(r, s)` signature and normalizes `s` to canonical
/// EIP-2 low-s form (`s <= secp256k1::N / 2`).
pub fn decode_der_signature_low_s(der_bytes: &[u8]) -> Result<(U256, U256), SignerError> {
    let sig = k256::ecdsa::Signature::from_der(der_bytes)
        .map_err(|e| SignerError::InvalidSignatureDer(e.to_string()))?;
    let raw = sig.to_bytes();
    let r = U256::from_be_slice(&raw[0..32]);
    let mut s = U256::from_be_slice(&raw[32..64]);

    if r.is_zero() || r >= SECP256K1_N || s.is_zero() || s >= SECP256K1_N {
        return Err(SignerError::InvalidSignatureDer(
            "signature scalar out of valid secp256k1 range".to_owned(),
        ));
    }
    if s > SECP256K1_N_HALF {
        s = SECP256K1_N - s;
    }
    Ok((r, s))
}

/// Determines the secp256k1 recovery parity (`false` = 0/27, `true` = 1/28)
/// such that `ecrecover(digest, r, s, parity) == expected_addr`.
pub fn recover_parity_for_address(
    digest: &B256,
    r: U256,
    s: U256,
    expected_addr: Address,
) -> Result<bool, SignerError> {
    let r_b = B256::from(r.to_be_bytes::<32>());
    let s_b = B256::from(s.to_be_bytes::<32>());
    for parity in [false, true] {
        let candidate = Signature::from_scalars_and_parity(r_b, s_b, parity);
        if let Ok(recovered) = candidate.recover_address_from_prehash(digest) {
            if recovered == expected_addr {
                return Ok(parity);
            }
        }
    }
    Err(SignerError::RecoveryIdNotFound)
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn build_sigv4_authorization(
    cfg: &AwsKmsConfig,
    host_header: &str,
    canonical_uri: &str,
    amz_target: &str,
    amz_date: &str,
    date_stamp: &str,
    payload_hash: &str,
) -> String {
    let mut canonical_headers = format!(
        "content-type:application/x-amz-json-1.1\n\
         host:{host_header}\n\
         x-amz-date:{amz_date}\n"
    );
    let mut signed_headers = "content-type;host;x-amz-date".to_owned();

    if let Some(ref token) = cfg.session_token {
        canonical_headers.push_str(&format!("x-amz-security-token:{token}\n"));
        signed_headers.push_str(";x-amz-security-token");
    }
    canonical_headers.push_str(&format!("x-amz-target:{amz_target}\n"));
    signed_headers.push_str(";x-amz-target");

    let canonical_request =
        format!("POST\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}");
    let credential_scope = format!("{date_stamp}/{}/kms/aws4_request", cfg.region);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let k_date = hmac_sha256(
        format!("AWS4{}", cfg.secret_access_key).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, cfg.region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"kms");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    format!(
        "AWS4-HMAC-SHA256 Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
        cfg.access_key_id
    )
}

async fn send_kms_request(
    http: &reqwest::Client,
    endpoint: &Url,
    cfg: &AwsKmsConfig,
    amz_target: &str,
    payload: &str,
) -> Result<Vec<u8>, SignerError> {
    let host_str = endpoint
        .host_str()
        .ok_or_else(|| SignerError::InvalidEndpointUrl("missing host".to_owned()))?;
    let host_header = match endpoint.port() {
        Some(port) => format!("{host_str}:{port}"),
        None => host_str.to_owned(),
    };
    let canonical_uri = if endpoint.path().is_empty() {
        "/"
    } else {
        endpoint.path()
    };

    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let payload_hash = sha256_hex(payload.as_bytes());

    let auth_header = build_sigv4_authorization(
        cfg,
        &host_header,
        canonical_uri,
        amz_target,
        &amz_date,
        &date_stamp,
        &payload_hash,
    );

    let mut req = http
        .post(endpoint.clone())
        .header(CONTENT_TYPE, "application/x-amz-json-1.1")
        .header(HOST, &host_header)
        .header("x-amz-target", amz_target)
        .header("x-amz-date", &amz_date)
        .header("x-amz-content-sha256", &payload_hash)
        .header("authorization", auth_header)
        .body(payload.to_owned());

    if let Some(ref token) = cfg.session_token {
        req = req.header("x-amz-security-token", token);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| SignerError::KmsRequest(e.to_string()))?;
    let status = resp.status();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| SignerError::KmsResponse(e.to_string()))?;

    if !status.is_success() {
        let preview = String::from_utf8_lossy(&bytes);
        return Err(SignerError::KmsRequest(format!(
            "{amz_target} returned HTTP {status}: {preview}"
        )));
    }
    Ok(bytes.to_vec())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::HeaderMap;
    use axum::routing::post;
    use axum::Router;
    use k256::ecdsa::signature::hazmat::PrehashSigner;
    use k256::ecdsa::SigningKey;
    use tokio::net::TcpListener;

    use super::*;

    const TEST_PK_HEX: &str = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";

    fn test_signing_key() -> SigningKey {
        let raw = hex::decode(TEST_PK_HEX.strip_prefix("0x").unwrap()).unwrap();
        SigningKey::from_slice(&raw).unwrap()
    }

    fn encode_der_int(val: &[u8]) -> Vec<u8> {
        let mut trimmed = val;
        while trimmed.len() > 1 && trimmed[0] == 0 {
            trimmed = &trimmed[1..];
        }
        let mut out = Vec::with_capacity(trimmed.len() + 3);
        out.push(0x02);
        if trimmed[0] & 0x80 != 0 {
            out.push((trimmed.len() + 1) as u8);
            out.push(0x00);
        } else {
            out.push(trimmed.len() as u8);
        }
        out.extend_from_slice(trimmed);
        out
    }

    fn encode_der_sig_raw(r: &[u8; 32], s: &[u8; 32]) -> Vec<u8> {
        let ri = encode_der_int(r);
        let si = encode_der_int(s);
        let mut out = Vec::with_capacity(ri.len() + si.len() + 2);
        out.push(0x30);
        out.push((ri.len() + si.len()) as u8);
        out.extend_from_slice(&ri);
        out.extend_from_slice(&si);
        out
    }

    fn encode_spki_secp256k1(vk: &VerifyingKey) -> Vec<u8> {
        const PREFIX: [u8; 23] = [
            0x30, 0x56, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06,
            0x05, 0x2b, 0x81, 0x04, 0x00, 0x0a, 0x03, 0x42, 0x00,
        ];
        let point = vk.to_encoded_point(false);
        let mut out = Vec::with_capacity(PREFIX.len() + point.as_bytes().len());
        out.extend_from_slice(&PREFIX);
        out.extend_from_slice(point.as_bytes());
        out
    }

    #[test]
    fn spki_der_matches_alloy_private_key_address() {
        let sk = test_signing_key();
        let spki = encode_spki_secp256k1(sk.verifying_key());
        let derived = evm_address_from_spki_der(&spki).unwrap();
        let expected = PrivateKeySigner::from_str(TEST_PK_HEX).unwrap().address();
        assert_eq!(derived, expected);
    }

    #[test]
    fn der_decode_normalizes_high_s_to_low_s_and_rejects_garbage() {
        let sk = test_signing_key();
        let digest = keccak256(b"pay402-kms-der-test");
        let (sig, _): (k256::ecdsa::Signature, _) = sk.sign_prehash(digest.as_slice()).unwrap();
        let raw = sig.to_bytes();
        let r_bytes: [u8; 32] = raw[0..32].try_into().unwrap();
        let s_low = U256::from_be_slice(&raw[32..64]);
        let s_high = SECP256K1_N - s_low;

        let der_high = encode_der_sig_raw(&r_bytes, &s_high.to_be_bytes::<32>());
        let (r_out, s_out) = decode_der_signature_low_s(&der_high).unwrap();
        assert_eq!(r_out, U256::from_be_bytes(r_bytes));
        assert!(s_out <= SECP256K1_N_HALF);
        assert_eq!(s_out, s_low.min(SECP256K1_N - s_low));

        assert!(decode_der_signature_low_s(b"not-valid-der").is_err());
    }

    #[test]
    fn recover_parity_finds_exact_address() {
        let sk = test_signing_key();
        let expected = PrivateKeySigner::from_str(TEST_PK_HEX).unwrap().address();
        let mut saw_false = false;
        let mut saw_true = false;

        for i in 0u64..32 {
            let digest = keccak256(i.to_be_bytes());
            let (sig, _): (k256::ecdsa::Signature, _) = sk.sign_prehash(digest.as_slice()).unwrap();
            let (r, s) = decode_der_signature_low_s(sig.to_der().as_bytes()).unwrap();
            let parity = recover_parity_for_address(&digest, r, s, expected).unwrap();
            let recovered = Signature::from_scalars_and_parity(
                B256::from(r.to_be_bytes::<32>()),
                B256::from(s.to_be_bytes::<32>()),
                parity,
            )
            .recover_address_from_prehash(&digest)
            .unwrap();
            assert_eq!(recovered, expected);
            if parity {
                saw_true = true;
            } else {
                saw_false = true;
            }
        }
        assert!(saw_false && saw_true, "expected to exercise both parities");
    }

    #[tokio::test]
    async fn aws_kms_signer_signs_against_mock_http_server() {
        let sk = Arc::new(test_signing_key());
        let expected_addr = PrivateKeySigner::from_str(TEST_PK_HEX).unwrap().address();

        async fn mock_kms(
            State(sk): State<Arc<SigningKey>>,
            headers: HeaderMap,
            body: Bytes,
        ) -> axum::Json<serde_json::Value> {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .expect("SigV4 authorization header required");
            assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential="));
            assert!(headers.get("x-amz-date").is_some());

            let target = headers
                .get("x-amz-target")
                .and_then(|v| v.to_str().ok())
                .expect("x-amz-target required");
            let val: serde_json::Value = serde_json::from_slice(&body).unwrap();

            match target {
                "TrentService.GetPublicKey" => {
                    let spki = encode_spki_secp256k1(sk.verifying_key());
                    axum::Json(json!({
                        "PublicKey": BASE64_STANDARD.encode(spki),
                    }))
                }
                "TrentService.Sign" => {
                    assert_eq!(val["MessageType"], "DIGEST");
                    assert_eq!(val["SigningAlgorithm"], "ECDSA_SHA_256");
                    let digest = BASE64_STANDARD
                        .decode(val["Message"].as_str().unwrap())
                        .unwrap();
                    let (sig, _): (k256::ecdsa::Signature, _) = sk.sign_prehash(&digest).unwrap();
                    // Force high-s DER to prove client normalizes low-s over the wire.
                    let raw = sig.to_bytes();
                    let r_bytes: [u8; 32] = raw[0..32].try_into().unwrap();
                    let s_val = U256::from_be_slice(&raw[32..64]);
                    let s_high = if s_val <= SECP256K1_N_HALF {
                        SECP256K1_N - s_val
                    } else {
                        s_val
                    };
                    let der = encode_der_sig_raw(&r_bytes, &s_high.to_be_bytes::<32>());
                    axum::Json(json!({
                        "Signature": BASE64_STANDARD.encode(der),
                    }))
                }
                other => panic!("unexpected KMS target: {other}"),
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route("/", post(mock_kms)).with_state(sk);
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cfg = AwsKmsConfig {
            key_id: "alias/pay402-test".to_owned(),
            region: "us-east-1".to_owned(),
            endpoint_url: format!("http://{addr}"),
            access_key_id: "AKIA_MOCK_TEST".to_owned(),
            secret_access_key: "SECRET_MOCK_TEST".to_owned(),
            session_token: None,
        };
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("SECRET_MOCK_TEST"));
        assert!(dbg.contains("[REDACTED]"));

        let signer = AwsKmsSigner::new(cfg, 84_532).await.unwrap();
        assert_eq!(SettlementSigner::address(&signer), expected_addr);

        let digest = keccak256(b"pay402-settlement-tx-digest");
        let sig = signer.sign_digest(&digest).await.unwrap();
        let recovered = sig.recover_address_from_prehash(&digest).unwrap();
        assert_eq!(recovered, expected_addr);
        assert!(sig.s() <= SECP256K1_N_HALF, "signature must be low-s");

        server.abort();
    }
}
