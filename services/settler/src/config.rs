use std::env;
use std::fmt;
use std::net::SocketAddr;
use std::str::FromStr;

use alloy_primitives::Address;
use thiserror::Error;

/// Default capped-beta per-transaction ceiling ($10.00 in micro-USDC).
pub const DEFAULT_BETA_MAX_PER_TX_MICRO_USDC: u64 = 10_000_000;

/// Default minimum relayer ETH balance (0.01 ETH in wei).
pub const DEFAULT_MIN_ETH_BALANCE_WEI: u128 = 10_000_000_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppEnv {
    Development,
    Staging,
    Production,
}

impl AppEnv {
    fn parse(raw: &str) -> Result<Self, ConfigError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "development" | "dev" => Ok(Self::Development),
            "staging" | "stage" => Ok(Self::Staging),
            "production" | "prod" => Ok(Self::Production),
            other => Err(ConfigError::InvalidVar {
                var: "PAY402_ENV",
                reason: format!("expected development|staging|production, got '{other}'"),
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignerMode {
    LocalDev,
    AwsKms,
}

impl SignerMode {
    fn parse(raw: &str) -> Result<Self, ConfigError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "local_dev" | "local" => Ok(Self::LocalDev),
            "aws_kms" | "kms" => Ok(Self::AwsKms),
            other => Err(ConfigError::InvalidVar {
                var: "SETTLER_SIGNER_MODE",
                reason: format!("expected local_dev|aws_kms, got '{other}'"),
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ConfigError {
    #[error("missing required environment variable: {0}")]
    MissingVar(&'static str),
    #[error("invalid value for environment variable {var}: {reason}")]
    InvalidVar { var: &'static str, reason: String },
}

/// Startup configuration for the isolated settlement worker.
///
/// Only `services/settler` is permitted to read relayer signing credentials.
#[derive(Clone, PartialEq, Eq)]
pub struct SettlerConfig {
    pub env: AppEnv,
    pub signer_mode: SignerMode,
    pub database_url: String,
    pub redis_url: String,
    pub rpc_url: String,
    pub chain_id: u64,
    pub splitter_address: Address,
    pub relayer_private_key: Option<String>,
    pub aws_kms_key_id: Option<String>,
    pub aws_region: String,
    pub aws_kms_endpoint_url: Option<String>,
    pub aws_access_key_id: Option<String>,
    pub aws_secret_access_key: Option<String>,
    pub aws_session_token: Option<String>,
    pub beta_max_per_tx_micro_usdc: u64,
    pub min_eth_balance_wei: u128,
    pub max_gas_price_gwei: u64,
    pub max_settle_retries: u32,
    pub retry_base_delay_ms: u64,
    pub stream_key: String,
    pub dlq_stream_key: String,
    pub consumer_group: String,
    pub consumer_name: String,
    pub metrics_bind_addr: Option<SocketAddr>,
}

impl fmt::Debug for SettlerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettlerConfig")
            .field("env", &self.env)
            .field("signer_mode", &self.signer_mode)
            .field("database_url", &"[REDACTED]")
            .field("redis_url", &"[REDACTED]")
            .field("rpc_url", &self.rpc_url)
            .field("chain_id", &self.chain_id)
            .field("splitter_address", &self.splitter_address)
            .field(
                "relayer_private_key",
                &self.relayer_private_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("aws_kms_key_id", &self.aws_kms_key_id)
            .field("aws_region", &self.aws_region)
            .field("aws_kms_endpoint_url", &self.aws_kms_endpoint_url)
            .field(
                "aws_access_key_id",
                &self.aws_access_key_id.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "aws_secret_access_key",
                &self.aws_secret_access_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "aws_session_token",
                &self.aws_session_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "beta_max_per_tx_micro_usdc",
                &self.beta_max_per_tx_micro_usdc,
            )
            .field("min_eth_balance_wei", &self.min_eth_balance_wei)
            .field("max_gas_price_gwei", &self.max_gas_price_gwei)
            .field("max_settle_retries", &self.max_settle_retries)
            .field("retry_base_delay_ms", &self.retry_base_delay_ms)
            .field("stream_key", &self.stream_key)
            .field("dlq_stream_key", &self.dlq_stream_key)
            .field("consumer_group", &self.consumer_group)
            .field("consumer_name", &self.consumer_name)
            .field("metrics_bind_addr", &self.metrics_bind_addr)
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
        let non_empty = |var: &'static str| -> Option<String> {
            lookup(var)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };

        let required = |var: &'static str| -> Result<String, ConfigError> {
            non_empty(var).ok_or(ConfigError::MissingVar(var))
        };

        let parse_or = |var: &'static str, default: &str| -> String {
            non_empty(var).unwrap_or_else(|| default.to_owned())
        };

        let parse_u64 = |var: &'static str, default: u64| -> Result<u64, ConfigError> {
            match non_empty(var) {
                Some(raw) => raw.parse::<u64>().map_err(|e| ConfigError::InvalidVar {
                    var,
                    reason: e.to_string(),
                }),
                None => Ok(default),
            }
        };

        let parse_u128 = |var: &'static str, default: u128| -> Result<u128, ConfigError> {
            match non_empty(var) {
                Some(raw) => raw.parse::<u128>().map_err(|e| ConfigError::InvalidVar {
                    var,
                    reason: e.to_string(),
                }),
                None => Ok(default),
            }
        };

        let parse_u32 = |var: &'static str, default: u32| -> Result<u32, ConfigError> {
            match non_empty(var) {
                Some(raw) => raw.parse::<u32>().map_err(|e| ConfigError::InvalidVar {
                    var,
                    reason: e.to_string(),
                }),
                None => Ok(default),
            }
        };

        let env_mode = AppEnv::parse(&parse_or("PAY402_ENV", "development"))?;
        let signer_mode = SignerMode::parse(&parse_or("SETTLER_SIGNER_MODE", "local_dev"))?;

        // Fail-closed production guard: forbid raw local private keys in production.
        if env_mode == AppEnv::Production && signer_mode == SignerMode::LocalDev {
            return Err(ConfigError::InvalidVar {
                var: "SETTLER_SIGNER_MODE",
                reason: "local_dev signer mode is strictly forbidden when PAY402_ENV=production; use aws_kms".to_owned(),
            });
        }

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

        let (
            relayer_private_key,
            aws_kms_key_id,
            aws_region,
            aws_kms_endpoint_url,
            aws_access_key_id,
            aws_secret_access_key,
            aws_session_token,
        ) = match signer_mode {
            SignerMode::LocalDev => {
                let pk = required("RELAYER_PRIVATE_KEY")?;
                (
                    Some(pk),
                    None,
                    non_empty("AWS_REGION")
                        .or_else(|| non_empty("AWS_DEFAULT_REGION"))
                        .unwrap_or_else(|| "us-east-1".to_owned()),
                    None,
                    None,
                    None,
                    None,
                )
            }
            SignerMode::AwsKms => {
                let key_id = required("AWS_KMS_KEY_ID")?;
                let access_key = required("AWS_ACCESS_KEY_ID")?;
                let secret_key = required("AWS_SECRET_ACCESS_KEY")?;
                let region = non_empty("AWS_REGION")
                    .or_else(|| non_empty("AWS_DEFAULT_REGION"))
                    .unwrap_or_else(|| "us-east-1".to_owned());
                let endpoint = non_empty("AWS_KMS_ENDPOINT_URL");
                let session_token = non_empty("AWS_SESSION_TOKEN");
                (
                    None,
                    Some(key_id),
                    region,
                    endpoint,
                    Some(access_key),
                    Some(secret_key),
                    session_token,
                )
            }
        };

        let chain_id = parse_u64("CHAIN_ID", 84_532)?;
        let beta_max_per_tx_micro_usdc = parse_u64(
            "SETTLER_BETA_MAX_PER_TX_MICRO_USDC",
            DEFAULT_BETA_MAX_PER_TX_MICRO_USDC,
        )?;
        let min_eth_balance_wei =
            parse_u128("SETTLER_MIN_ETH_BALANCE_WEI", DEFAULT_MIN_ETH_BALANCE_WEI)?;
        let max_gas_price_gwei = parse_u64("MAX_GAS_PRICE_GWEI", 50)?;
        let max_settle_retries = parse_u32("MAX_SETTLE_RETRIES", 3)?.max(1);
        let retry_base_delay_ms = parse_u64("RETRY_BASE_DELAY_MS", 500)?;

        let metrics_raw =
            non_empty("SETTLER_METRICS_BIND_ADDR").or_else(|| non_empty("METRICS_BIND_ADDR"));
        let metrics_bind_addr = match metrics_raw.as_deref() {
            None => None,
            Some(v)
                if v.eq_ignore_ascii_case("disabled")
                    || v.eq_ignore_ascii_case("off")
                    || v.eq_ignore_ascii_case("none") =>
            {
                None
            }
            Some(raw) => Some(
                raw.parse::<SocketAddr>()
                    .map_err(|e| ConfigError::InvalidVar {
                        var: "SETTLER_METRICS_BIND_ADDR",
                        reason: e.to_string(),
                    })?,
            ),
        };

        let default_consumer = format!("settler-{}", std::process::id());

        Ok(Self {
            env: env_mode,
            signer_mode,
            database_url,
            redis_url,
            rpc_url,
            chain_id,
            splitter_address,
            relayer_private_key,
            aws_kms_key_id,
            aws_region,
            aws_kms_endpoint_url,
            aws_access_key_id,
            aws_secret_access_key,
            aws_session_token,
            beta_max_per_tx_micro_usdc,
            min_eth_balance_wei,
            max_gas_price_gwei,
            max_settle_retries,
            retry_base_delay_ms,
            stream_key: parse_or("SETTLEMENT_STREAM_KEY", "stream:settlements"),
            dlq_stream_key: parse_or("SETTLEMENT_DLQ_STREAM_KEY", "stream:settlements:dlq"),
            consumer_group: parse_or("SETTLEMENT_CONSUMER_GROUP", "settlers"),
            consumer_name: parse_or("SETTLEMENT_CONSUMER_NAME", &default_consumer),
            metrics_bind_addr,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn base_vars() -> HashMap<&'static str, &'static str> {
        HashMap::from([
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
        ])
    }

    #[test]
    fn config_requires_core_urls() {
        let vars = HashMap::from([("RELAYER_PRIVATE_KEY", "0x01")]);
        let err = SettlerConfig::from_lookup(|k| vars.get(k).map(|v| (*v).to_owned()))
            .expect_err("empty env must fail");
        assert_eq!(err, ConfigError::MissingVar("DATABASE_URL"));
    }

    #[test]
    fn config_redacts_relayer_private_key_in_debug() {
        let secret = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let mut vars = base_vars();
        vars.insert("RELAYER_PRIVATE_KEY", secret);

        let cfg =
            SettlerConfig::from_lookup(|k| vars.get(k).map(|v| (*v).to_owned())).expect("valid");
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains(secret));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[test]
    fn config_rejects_local_dev_signer_in_production() {
        let mut vars = base_vars();
        vars.insert("PAY402_ENV", "production");
        vars.insert("SETTLER_SIGNER_MODE", "local_dev");
        vars.insert(
            "RELAYER_PRIVATE_KEY",
            "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        );

        let err = SettlerConfig::from_lookup(|k| vars.get(k).map(|v| (*v).to_owned()))
            .expect_err("production + local_dev MUST be rejected");
        assert!(matches!(
            err,
            ConfigError::InvalidVar {
                var: "SETTLER_SIGNER_MODE",
                ..
            }
        ));
    }

    #[test]
    fn config_accepts_aws_kms_in_production_and_redacts_secrets() {
        let mut vars = base_vars();
        vars.insert("PAY402_ENV", "production");
        vars.insert("SETTLER_SIGNER_MODE", "aws_kms");
        vars.insert("AWS_KMS_KEY_ID", "alias/pay402-mainnet-relayer");
        vars.insert("AWS_REGION", "us-east-1");
        vars.insert("AWS_ACCESS_KEY_ID", "AKIAIOSFODNN7EXAMPLE");
        vars.insert(
            "AWS_SECRET_ACCESS_KEY",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        );
        vars.insert("AWS_SESSION_TOKEN", "session-token-secret-xyz");
        vars.insert("AWS_KMS_ENDPOINT_URL", "http://127.0.0.1:19999");

        let cfg =
            SettlerConfig::from_lookup(|k| vars.get(k).map(|v| (*v).to_owned())).expect("valid");
        assert_eq!(cfg.env, AppEnv::Production);
        assert_eq!(cfg.signer_mode, SignerMode::AwsKms);
        assert_eq!(cfg.relayer_private_key, None);
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!dbg.contains("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"));
        assert!(!dbg.contains("session-token-secret-xyz"));
        assert!(dbg.contains("[REDACTED]"));
    }
}
