use std::env;
use std::fmt;
use std::net::SocketAddr;
use std::str::FromStr;

use alloy_primitives::Address;
use pay402_core::{Eip3009DomainConfig, DEFAULT_USDC_EIP712_NAME, DEFAULT_USDC_EIP712_VERSION};
use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ConfigError {
    #[error("missing required environment variable: {0}")]
    MissingVar(&'static str),
    #[error("invalid value for environment variable {var}: {reason}")]
    InvalidVar { var: &'static str, reason: String },
}

/// Runtime configuration for the public data-plane reverse proxy.
#[derive(Clone, PartialEq, Eq)]
pub struct ProxyConfig {
    pub bind_addr: SocketAddr,
    pub database_url: String,
    pub redis_url: String,
    pub rpc_url: String,
    pub chain_id: u64,
    pub network: String,
    pub usdc_address: Address,
    pub splitter_address: Address,
    pub eip712_name: String,
    pub eip712_version: String,
    pub allow_local_upstream: bool,
    pub require_agent_policy: bool,
    pub upstream_timeout_secs: u64,
    pub upstream_connect_timeout_secs: u64,
    pub rpc_timeout_secs: u64,
    pub http_header_read_timeout_secs: u64,
    pub http_request_timeout_secs: u64,
    pub route_cache_ttl_ms: u64,
    pub stream_key: String,
    pub beta_max_per_tx_micro_usdc: u64,
    pub beta_global_daily_cap_micro_usdc: u64,
    pub metrics_bind_addr: Option<SocketAddr>,
}

impl fmt::Debug for ProxyConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProxyConfig")
            .field("bind_addr", &self.bind_addr)
            .field("database_url", &"[REDACTED]")
            .field("redis_url", &"[REDACTED]")
            .field("rpc_url", &self.rpc_url)
            .field("chain_id", &self.chain_id)
            .field("network", &self.network)
            .field("usdc_address", &self.usdc_address)
            .field("splitter_address", &self.splitter_address)
            .field("eip712_name", &self.eip712_name)
            .field("eip712_version", &self.eip712_version)
            .field("allow_local_upstream", &self.allow_local_upstream)
            .field("require_agent_policy", &self.require_agent_policy)
            .field("upstream_timeout_secs", &self.upstream_timeout_secs)
            .field(
                "upstream_connect_timeout_secs",
                &self.upstream_connect_timeout_secs,
            )
            .field("rpc_timeout_secs", &self.rpc_timeout_secs)
            .field(
                "http_header_read_timeout_secs",
                &self.http_header_read_timeout_secs,
            )
            .field("http_request_timeout_secs", &self.http_request_timeout_secs)
            .field("route_cache_ttl_ms", &self.route_cache_ttl_ms)
            .field("stream_key", &self.stream_key)
            .field(
                "beta_max_per_tx_micro_usdc",
                &self.beta_max_per_tx_micro_usdc,
            )
            .field(
                "beta_global_daily_cap_micro_usdc",
                &self.beta_global_daily_cap_micro_usdc,
            )
            .field("metrics_bind_addr", &self.metrics_bind_addr)
            .finish()
    }
}

impl ProxyConfig {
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

        let parse_address = |var: &'static str| -> Result<Address, ConfigError> {
            let raw = required(var)?;
            let addr = Address::from_str(&raw).map_err(|e| ConfigError::InvalidVar {
                var,
                reason: e.to_string(),
            })?;
            if addr == Address::ZERO {
                return Err(ConfigError::InvalidVar {
                    var,
                    reason: "zero address is not allowed".to_owned(),
                });
            }
            Ok(addr)
        };

        let bind_addr = parse_or("PROXY_BIND_ADDR", "127.0.0.1:8080")
            .parse::<SocketAddr>()
            .map_err(|e| ConfigError::InvalidVar {
                var: "PROXY_BIND_ADDR",
                reason: e.to_string(),
            })?;

        let allow_local_upstream = matches!(
            lookup("PAY402_ALLOW_LOCAL_UPSTREAM")
                .map(|v| v.trim().to_ascii_lowercase())
                .as_deref(),
            Some("true" | "1" | "yes")
        );

        let require_agent_policy = matches!(
            lookup("PAY402_REQUIRE_AGENT_POLICY")
                .map(|v| v.trim().to_ascii_lowercase())
                .as_deref(),
            Some("true" | "1" | "yes")
        );

        let chain_id = parse_u64("CHAIN_ID", 84_532)?;
        if chain_id == 0 {
            return Err(ConfigError::InvalidVar {
                var: "CHAIN_ID",
                reason: "must be greater than zero".to_owned(),
            });
        }

        let metrics_raw = lookup("PROXY_METRICS_BIND_ADDR")
            .or_else(|| lookup("METRICS_BIND_ADDR"))
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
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
                        var: "PROXY_METRICS_BIND_ADDR",
                        reason: e.to_string(),
                    })?,
            ),
        };

        Ok(Self {
            bind_addr,
            database_url: required("DATABASE_URL")?,
            redis_url: required("REDIS_URL")?,
            rpc_url: required("RPC_URL")?,
            chain_id,
            network: parse_or("PAY402_NETWORK", "base-sepolia"),
            usdc_address: parse_address("USDC_CONTRACT_ADDRESS")?,
            splitter_address: parse_address("SPLITTER_CONTRACT_ADDRESS")?,
            eip712_name: parse_or("USDC_EIP712_NAME", DEFAULT_USDC_EIP712_NAME),
            eip712_version: parse_or("USDC_EIP712_VERSION", DEFAULT_USDC_EIP712_VERSION),
            allow_local_upstream,
            require_agent_policy,
            upstream_timeout_secs: parse_u64("UPSTREAM_TIMEOUT_SECS", 25)?,
            upstream_connect_timeout_secs: parse_u64("UPSTREAM_CONNECT_TIMEOUT_SECS", 5)?,
            rpc_timeout_secs: parse_u64("RPC_TIMEOUT_SECS", 10)?,
            http_header_read_timeout_secs: parse_u64("PROXY_HEADER_READ_TIMEOUT_SECS", 10)?,
            http_request_timeout_secs: parse_u64("PROXY_REQUEST_TIMEOUT_SECS", 35)?,
            route_cache_ttl_ms: parse_u64("PAY402_ROUTE_CACHE_TTL_MS", 2_000)?,
            stream_key: parse_or("SETTLEMENT_STREAM_KEY", "stream:settlements"),
            beta_max_per_tx_micro_usdc: parse_u64("PAY402_BETA_MAX_PER_TX_MICRO_USDC", 10_000_000)?,
            beta_global_daily_cap_micro_usdc: parse_u64(
                "PAY402_BETA_GLOBAL_DAILY_CAP_MICRO_USDC",
                500_000_000,
            )?,
            metrics_bind_addr,
        })
    }

    pub fn eip3009_domain(&self) -> Eip3009DomainConfig {
        Eip3009DomainConfig {
            name: self.eip712_name.clone(),
            version: self.eip712_version.clone(),
            chain_id: self.chain_id,
            usdc_address: self.usdc_address,
        }
    }
}
