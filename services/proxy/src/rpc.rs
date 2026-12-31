use std::time::Duration;

use alloy_primitives::{Address, B256, U256};
use alloy_sol_types::{sol, SolCall};
use reqwest::redirect::Policy;
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;
use thiserror::Error;

sol! {
    function balanceOf(address account) external view returns (uint256);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}

#[derive(Debug, Error)]
pub enum RpcError {
    #[error("HTTP request to RPC failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("JSON-RPC error: {0}")]
    JsonRpc(String),
    #[error("invalid hex response from RPC: {0}")]
    InvalidHex(String),
    #[error("ABI decode failed: {0}")]
    AbiDecode(String),
}

#[derive(Clone)]
pub struct ReadOnlyRpcClient {
    client: Client,
    rpc_url: String,
}

#[derive(Debug, Deserialize)]
struct JsonRpcResponse {
    result: Option<String>,
    error: Option<JsonRpcErrorObj>,
}

#[derive(Debug, Deserialize)]
struct JsonRpcErrorObj {
    code: i64,
    message: String,
}

impl ReadOnlyRpcClient {
    pub fn new(rpc_url: String, timeout: Duration) -> Result<Self, RpcError> {
        let client = Client::builder()
            .redirect(Policy::none())
            .timeout(timeout)
            .build()?;
        Ok(Self { client, rpc_url })
    }

    async fn eth_call(&self, to: Address, data: Vec<u8>) -> Result<Vec<u8>, RpcError> {
        let payload = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_call",
            "params": [
                {
                    "to": format!("{to:#x}"),
                    "data": format!("0x{}", hex::encode(data)),
                },
                "latest"
            ]
        });

        let resp: JsonRpcResponse = self
            .client
            .post(&self.rpc_url)
            .json(&payload)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;

        if let Some(err) = resp.error {
            return Err(RpcError::JsonRpc(format!("{}: {}", err.code, err.message)));
        }

        let hex_result = resp
            .result
            .ok_or_else(|| RpcError::JsonRpc("missing result field".to_owned()))?;
        let stripped = hex_result
            .strip_prefix("0x")
            .or_else(|| hex_result.strip_prefix("0X"))
            .unwrap_or(&hex_result);

        hex::decode(stripped).map_err(|e| RpcError::InvalidHex(e.to_string()))
    }

    pub async fn usdc_balance_of(&self, usdc: Address, payer: Address) -> Result<U256, RpcError> {
        let calldata = balanceOfCall { account: payer }.abi_encode();
        let raw = self.eth_call(usdc, calldata).await?;
        let decoded = balanceOfCall::abi_decode_returns(&raw)
            .map_err(|e| RpcError::AbiDecode(e.to_string()))?;
        Ok(decoded)
    }

    pub async fn usdc_authorization_state(
        &self,
        usdc: Address,
        payer: Address,
        nonce: B256,
    ) -> Result<bool, RpcError> {
        let calldata = authorizationStateCall {
            authorizer: payer,
            nonce,
        }
        .abi_encode();
        let raw = self.eth_call(usdc, calldata).await?;
        let decoded = authorizationStateCall::abi_decode_returns(&raw)
            .map_err(|e| RpcError::AbiDecode(e.to_string()))?;
        Ok(decoded)
    }
}
