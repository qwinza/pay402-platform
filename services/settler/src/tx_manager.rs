use std::str::FromStr;

use alloy::providers::{Provider, ProviderBuilder};
use alloy::transports::http::reqwest::Url;
use alloy_primitives::{Address, B256, U256};
use pay402_core::{parse_signature_vrs, SettlementEvent, MAX_FEE_BPS};
use thiserror::Error;

use crate::signer::SettlementSigner;

const WEI_PER_GWEI: u128 = 1_000_000_000;

#[allow(clippy::too_many_arguments)]
mod splitter_bindings {
    use alloy::sol;

    sol! {
        #[sol(rpc)]
        interface IPaymentSplitter {
            function settle(
                address from,
                address provider,
                uint256 amount,
                uint16 feeBps,
                uint256 validAfter,
                uint256 validBefore,
                bytes32 requestHash,
                bytes32 salt,
                uint8 v,
                bytes32 r,
                bytes32 s
            ) external;
        }
    }
}

use splitter_bindings::IPaymentSplitter;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettleReceipt {
    pub tx_hash: String,
    pub gas_used: i64,
}

#[derive(Debug, Clone, Error)]
pub enum TxError {
    #[error("permanent validation or contract revert ({code}): {message}")]
    Permanent { code: &'static str, message: String },
    #[error("transient RPC or gas condition ({code}): {message}")]
    Transient { code: &'static str, message: String },
}

pub struct TxManager<S: SettlementSigner> {
    rpc_url: Url,
    splitter_address: Address,
    max_gas_price_wei: u128,
    beta_max_per_tx_micro_usdc: u64,
    min_eth_balance_wei: u128,
    signer: S,
}

impl<S: SettlementSigner> TxManager<S> {
    pub fn new(
        rpc_url_str: &str,
        splitter_address: Address,
        max_gas_price_gwei: u64,
        beta_max_per_tx_micro_usdc: u64,
        min_eth_balance_wei: u128,
        signer: S,
    ) -> Result<Self, TxError> {
        let rpc_url = Url::parse(rpc_url_str).map_err(|e| TxError::Permanent {
            code: "INVALID_RPC_URL",
            message: e.to_string(),
        })?;
        let max_gas_price_wei = u128::from(max_gas_price_gwei).saturating_mul(WEI_PER_GWEI);
        Ok(Self {
            rpc_url,
            splitter_address,
            max_gas_price_wei,
            beta_max_per_tx_micro_usdc,
            min_eth_balance_wei,
            signer,
        })
    }

    pub fn relayer_address(&self) -> Address {
        self.signer.address()
    }

    /// Validates settlement event invariants, checks gas price ceiling,
    /// invokes `PaymentSplitter.settle(...)`, and awaits receipt confirmation.
    pub async fn settle_event(&self, event: &SettlementEvent) -> Result<SettleReceipt, TxError> {
        if event.fee_bps > MAX_FEE_BPS {
            return Err(TxError::Permanent {
                code: "FEE_BPS_EXCEEDS_MAX",
                message: format!("fee_bps {} exceeds {}", event.fee_bps, MAX_FEE_BPS),
            });
        }
        if event.amount_micro_usdc.as_u64() == 0 {
            return Err(TxError::Permanent {
                code: "ZERO_AMOUNT",
                message: "amount_micro_usdc must be greater than zero".to_owned(),
            });
        }
        if self.beta_max_per_tx_micro_usdc > 0
            && event.amount_micro_usdc.as_u64() > self.beta_max_per_tx_micro_usdc
        {
            return Err(TxError::Permanent {
                code: "SETTLER_BETA_CAP_EXCEEDED",
                message: format!(
                    "amount_micro_usdc {} exceeds settler beta cap {}",
                    event.amount_micro_usdc.as_u64(),
                    self.beta_max_per_tx_micro_usdc
                ),
            });
        }

        let from =
            Address::from_str(&event.authorization.from).map_err(|_| TxError::Permanent {
                code: "INVALID_PAYER_ADDRESS",
                message: "invalid authorization.from address".to_owned(),
            })?;
        let provider_addr =
            Address::from_str(&event.provider_wallet).map_err(|_| TxError::Permanent {
                code: "INVALID_PROVIDER_ADDRESS",
                message: "invalid provider_wallet address".to_owned(),
            })?;
        if from == Address::ZERO || provider_addr == Address::ZERO {
            return Err(TxError::Permanent {
                code: "ZERO_ADDRESS",
                message: "from and provider must be non-zero addresses".to_owned(),
            });
        }

        let request_hash = B256::from_str(&event.request_hash).map_err(|_| TxError::Permanent {
            code: "INVALID_REQUEST_HASH",
            message: "invalid request_hash bytes32".to_owned(),
        })?;
        let salt = B256::from_str(&event.salt).map_err(|_| TxError::Permanent {
            code: "INVALID_SALT",
            message: "invalid salt bytes32".to_owned(),
        })?;
        let sig = parse_signature_vrs(&event.signature).map_err(|e| TxError::Permanent {
            code: "INVALID_SIGNATURE",
            message: e.to_string(),
        })?;

        let provider = ProviderBuilder::new()
            .wallet(self.signer.ethereum_wallet())
            .connect_http(self.rpc_url.clone());

        if self.min_eth_balance_wei > 0 {
            let relayer_addr = self.signer.address();
            let balance = provider
                .get_balance(relayer_addr)
                .await
                .map_err(|e| classify_rpc_error(e.to_string()))?;
            let min_bal = U256::from(self.min_eth_balance_wei);
            if balance < min_bal {
                tracing::error!(
                    relayer = %relayer_addr,
                    balance_wei = %balance,
                    min_eth_balance_wei = self.min_eth_balance_wei,
                    "RELAYER_LOW_ETH_BALANCE: postponing settlement until relayer is topped up"
                );
                return Err(TxError::Transient {
                    code: "RELAYER_LOW_ETH_BALANCE",
                    message: format!(
                        "relayer ETH balance {balance} wei is below minimum {} wei",
                        self.min_eth_balance_wei
                    ),
                });
            }
        }

        let gas_price = provider
            .get_gas_price()
            .await
            .map_err(|e| classify_rpc_error(e.to_string()))?;

        if self.max_gas_price_wei > 0 && gas_price > self.max_gas_price_wei {
            return Err(TxError::Transient {
                code: "GAS_PRICE_ABOVE_CAP",
                message: format!(
                    "network gas price {} wei exceeds cap {} wei",
                    gas_price, self.max_gas_price_wei
                ),
            });
        }

        let contract = IPaymentSplitter::new(self.splitter_address, provider);
        let call = contract.settle(
            from,
            provider_addr,
            U256::from(event.amount_micro_usdc.as_u64()),
            event.fee_bps,
            U256::from(event.authorization.valid_after),
            U256::from(event.authorization.valid_before),
            request_hash,
            salt,
            sig.v,
            sig.r,
            sig.s,
        );

        let pending = call
            .send()
            .await
            .map_err(|e| classify_rpc_error(e.to_string()))?;

        let receipt = pending
            .get_receipt()
            .await
            .map_err(|e| classify_rpc_error(e.to_string()))?;

        let tx_hash = format!("{:#x}", receipt.transaction_hash);
        if !receipt.status() {
            return Err(TxError::Permanent {
                code: "TX_REVERTED",
                message: format!("settlement transaction reverted on-chain: {tx_hash}"),
            });
        }

        let gas_used = i64::try_from(receipt.gas_used).unwrap_or(i64::MAX);
        Ok(SettleReceipt { tx_hash, gas_used })
    }
}

fn classify_rpc_error(msg: String) -> TxError {
    let lower = msg.to_ascii_lowercase();
    let is_revert = lower.contains("execution reverted")
        || lower.contains("revert")
        || lower.contains("authorization already used")
        || lower.contains("authorization expired")
        || lower.contains("authorization not yet valid")
        || lower.contains("invalid signature")
        || lower.contains("insufficient balance")
        || lower.contains("unauthorizedrelayer")
        || lower.contains("feebpsexc");

    if is_revert {
        TxError::Permanent {
            code: "CONTRACT_REVERT",
            message: msg,
        }
    } else {
        TxError::Transient {
            code: "RPC_TRANSIENT_ERROR",
            message: msg,
        }
    }
}
