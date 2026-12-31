use std::env;
use std::fmt;
use std::str::FromStr;

use alloy_primitives::Address;
use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ConfigError {
    #[error("missing required environment variable: {0}")]
    MissingVar(&'static str),
    #[error("invalid value for environment variable {var}: {reason}")]
    InvalidVar { var: &'static str, reason: String },
}

/// Startup configuration for the isolated settlement worker.
///
/// Only `services/settler` is permitted to read `RELAYER_PRIVATE_KEY`.
#[derive(Clone, PartialEq, Eq)]
pub struct SettlerConfig {
    pub database_url: String,
    pub redis_url: String,
    pub rpc_url: String,
    pub chain_id: u64,
    pub splitter_address: Address,
    pub relayer_private_key: String,
    pub max_gas_price_gwei: u64,
    pub max_settle_retries: u32,
    pub retry_base_delay_ms: u64,
    pub stream_key: String,
    pub dlq_stream_key: String,
    pub consumer_group: String,
    pub consumer_name: String,
}

impl fmt::Debug for SettlerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettlerConfig")
            .field("database_url", &"[REDACTED]")
            .field("redis_url", &"[REDACTED]")
            .field("rpc_url", &self.rpc_url)
            .field("chain_id", &self.chain_id)
            .field("splitter_address", &self.splitter_address)
            .field("relayer_private_key", &"[REDACTED]")
            .field("max_gas_price_gwei", &self.max_gas_price_gwei)
            .field("max_settle_retries", &self.max_settle_retries)
            .field("retry_base_delay_ms", &self.retry_base_delay_ms)
            .field("stream_key", &self.stream_key)
            .field("dlq_stream_key", &self.dlq_stream_key)
            .field("consumer_group", &self.consumer_group)
            .field("consumer_name", &self.consumer_name)
            .finish()
    }
}

impl SettlerConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|k| env::var(k).ok())
    }

    pub fn from_lookup<F>(lookup: F) -> Result<Self, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let required = |var: &'static str| -> Result<String, ConfigError> {
            lookup(var)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .ok_or(ConfigError::MissingVar(var))
        };

        let parse_or = |var: &'static str, default: &str| -> String {
            lookup(var)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| default.to_owned())
        };

        let parse_u64 = |var: &'static str, default: u64| -> Result<u64, ConfigError> {
            match lookup(var)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
            {
                Some(raw) => raw.parse::<u64>().map_err(|e| ConfigError::InvalidVar {
                    var,
                    reason: e.to_string(),
                }),
                None => Ok(default),
            }
        };

        let parse_u32 = |var: &'static str, default: u32| -> Result<u32, ConfigError> {
            match lookup(var)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
            {
                Some(raw) => raw.parse::<u32>().map_err(|e| ConfigError::InvalidVar {
                    var,
                    reason: e.to_string(),
                }),
                None => Ok(default),
            }
        };

        let database_url = required("DATABASE_URL")?;
        let redis_url = required("REDIS_URL")?;
        let rpc_url = required("RPC_URL")?;
        let splitter_raw = required("SPLITTER_CONTRACT_ADDRESS")?;
        let splitter_address =
            Address::from_str(&splitter_raw).map_err(|e| ConfigError::InvalidVar {
                var: "SPLITTER_CONTRACT_ADDRESS",
                reason: e.to_string(),
            })?;
        if splitter_address == Address::ZERO {
            return Err(ConfigError::InvalidVar {
                var: "SPLITTER_CONTRACT_ADDRESS",
                reason: "zero address is not allowed".to_owned(),
            });
        }

        let relayer_private_key = required("RELAYER_PRIVATE_KEY")?;
        let chain_id = parse_u64("CHAIN_ID", 84_532)?;
        let max_gas_price_gwei = parse_u64("MAX_GAS_PRICE_GWEI", 50)?;
        let max_settle_retries = parse_u32("MAX_SETTLE_RETRIES", 3)?.max(1);
        let retry_base_delay_ms = parse_u64("RETRY_BASE_DELAY_MS", 500)?;

        let default_consumer = format!("settler-{}", std::process::id());

        Ok(Self {
            database_url,
            redis_url,
            rpc_url,
            chain_id,
            splitter_address,
            relayer_private_key,
            max_gas_price_gwei,
            max_settle_retries,
            retry_base_delay_ms,
            stream_key: parse_or("SETTLEMENT_STREAM_KEY", "stream:settlements"),
            dlq_stream_key: parse_or("SETTLEMENT_DLQ_STREAM_KEY", "stream:settlements:dlq"),
            consumer_group: parse_or("SETTLEMENT_CONSUMER_GROUP", "settlers"),
            consumer_name: parse_or("SETTLEMENT_CONSUMER_NAME", &default_consumer),
        })
    }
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
            (
                "SPLITTER_CONTRACT_ADDRESS",
                "0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9",
            ),
            ("RELAYER_PRIVATE_KEY", secret),
        ]);

        let cfg =
            SettlerConfig::from_lookup(|k| vars.get(k).map(|v| (*v).to_owned())).expect("valid");
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains(secret));
        assert!(dbg.contains("[REDACTED]"));
    }
}
