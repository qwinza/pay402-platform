use std::env;
use std::fmt;

use thiserror::Error;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ConfigError {
    #[error("missing required environment variable: {0}")]
    MissingVar(&'static str),
}

/// Startup configuration for the isolated settlement worker.
///
/// Only `services/settler` is permitted to read `RELAYER_PRIVATE_KEY`.
#[derive(Clone, PartialEq, Eq)]
pub struct SettlerConfig {
    pub database_url: String,
    pub redis_url: String,
    pub rpc_url: String,
    pub relayer_private_key: Option<String>,
}

impl fmt::Debug for SettlerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettlerConfig")
            .field("database_url", &self.database_url)
            .field("redis_url", &self.redis_url)
            .field("rpc_url", &self.rpc_url)
            .field(
                "relayer_private_key",
                &self.relayer_private_key.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl SettlerConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        let lookup = |key: &str| env::var(key).ok();
        Self::from_lookup(lookup)
    }

    pub fn from_lookup<F>(lookup: F) -> Result<Self, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let required = |key: &'static str| -> Result<String, ConfigError> {
            lookup(key)
                .filter(|v| !v.trim().is_empty())
                .ok_or(ConfigError::MissingVar(key))
        };

        let database_url = required("DATABASE_URL")?;
        let redis_url = required("REDIS_URL")?;
        let rpc_url = required("RPC_URL")?;
        let relayer_private_key = lookup("RELAYER_PRIVATE_KEY").filter(|v| !v.trim().is_empty());

        Ok(Self {
            database_url,
            redis_url,
            rpc_url,
            relayer_private_key,
        })
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let config = SettlerConfig::from_env().expect("invalid settler configuration");

    tracing::info!(
        service = "pay402-settler",
        protocol = pay402_core::PROTOCOL_VERSION,
        signer_configured = config.relayer_private_key.is_some(),
        "settler skeleton configuration validated"
    );
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[test]
    fn config_requires_core_urls() {
        let empty = HashMap::<&str, &str>::new();
        let err = SettlerConfig::from_lookup(|k| empty.get(k).map(|v| (*v).to_owned()))
            .expect_err("empty env must fail");
        assert_eq!(err, ConfigError::MissingVar("DATABASE_URL"));
    }

    #[test]
    fn config_redacts_relayer_private_key_in_debug() {
        let secret = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let vars = HashMap::from([
            (
                "DATABASE_URL",
                "postgres://pay402:pw@127.0.0.1:5432/pay402_dev",
            ),
            ("REDIS_URL", "redis://127.0.0.1:6379"),
            ("RPC_URL", "http://127.0.0.1:8545"),
            ("RELAYER_PRIVATE_KEY", secret),
        ]);

        let cfg =
            SettlerConfig::from_lookup(|k| vars.get(k).map(|v| (*v).to_owned())).expect("valid");
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains(secret));
        assert!(dbg.contains("[REDACTED]"));
    }
}
