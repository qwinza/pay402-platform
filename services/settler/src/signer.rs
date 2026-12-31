use std::fmt;
use std::str::FromStr;

use alloy::network::EthereumWallet;
use alloy::signers::local::PrivateKeySigner;
use alloy::signers::Signer;
use alloy_primitives::Address;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum SignerError {
    #[error("invalid relayer private key configuration")]
    InvalidPrivateKey,
}

/// Signer abstraction allowing drop-in replacement with AWS/GCP KMS in production.
pub trait SettlementSigner: Send + Sync {
    fn address(&self) -> Address;
    fn ethereum_wallet(&self) -> EthereumWallet;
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
