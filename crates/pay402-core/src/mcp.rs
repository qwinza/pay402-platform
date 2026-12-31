use serde_json::Value;
use thiserror::Error;

/// Classification of a validated MCP JSON-RPC 2.0 request payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpRequestKind {
    FreeMethod(String),
    PaidToolCall { tool_name: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum McpParseError {
    #[error("invalid JSON payload")]
    InvalidJson,
    #[error("JSON-RPC batch arrays are not supported")]
    BatchUnsupported,
    #[error("JSON-RPC payload must be a JSON object")]
    InvalidStructure,
    #[error("JSON-RPC version must be \"2.0\"")]
    InvalidJsonRpcVersion,
    #[error("missing or empty JSON-RPC method")]
    MissingMethod,
    #[error("tools/call requires a non-empty params.name string")]
    MissingToolName,
    #[error("unsupported MCP method: {0}")]
    UnsupportedMethod(String),
}

/// Parses and classifies an MCP JSON-RPC 2.0 payload in fail-closed mode.
pub fn classify_mcp_payload(raw_bytes: &[u8]) -> Result<McpRequestKind, McpParseError> {
    let value: Value = serde_json::from_slice(raw_bytes).map_err(|_| McpParseError::InvalidJson)?;

    if matches!(value, Value::Array(_)) {
        return Err(McpParseError::BatchUnsupported);
    }

    let obj = value.as_object().ok_or(McpParseError::InvalidStructure)?;

    match obj.get("jsonrpc").and_then(Value::as_str) {
        Some("2.0") => {}
        _ => return Err(McpParseError::InvalidJsonRpcVersion),
    }

    let method = match obj.get("method").and_then(Value::as_str) {
        Some(m) if !m.trim().is_empty() => m,
        _ => return Err(McpParseError::MissingMethod),
    };

    match method {
        "initialize"
        | "notifications/initialized"
        | "ping"
        | "tools/list"
        | "resources/list"
        | "prompts/list" => Ok(McpRequestKind::FreeMethod(method.to_owned())),
        "tools/call" => {
            let tool_name = obj
                .get("params")
                .and_then(Value::as_object)
                .and_then(|params| params.get("name"))
                .and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
                .ok_or(McpParseError::MissingToolName)?;

            Ok(McpRequestKind::PaidToolCall {
                tool_name: tool_name.to_owned(),
            })
        }
        other => Err(McpParseError::UnsupportedMethod(other.to_owned())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_all_free_methods() {
        let free_methods = [
            "initialize",
            "notifications/initialized",
            "ping",
            "tools/list",
            "resources/list",
            "prompts/list",
        ];

        for method in free_methods {
            let payload = format!(r#"{{"jsonrpc":"2.0","id":1,"method":"{method}"}}"#);
            assert_eq!(
                classify_mcp_payload(payload.as_bytes()),
                Ok(McpRequestKind::FreeMethod(method.to_owned()))
            );
        }
    }

    #[test]
    fn classifies_paid_tool_call() {
        let payload = br#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"web_search","arguments":{"q":"pay402"}}}"#;
        assert_eq!(
            classify_mcp_payload(payload),
            Ok(McpRequestKind::PaidToolCall {
                tool_name: "web_search".to_owned(),
            })
        );
    }

    #[test]
    fn rejects_tool_call_with_missing_or_invalid_name() {
        let cases: &[&[u8]] = &[
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/call"}"#,
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}"#,
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":""}}"#,
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"   "}}"#,
            br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":123}}"#,
        ];
        for payload in cases {
            assert_eq!(
                classify_mcp_payload(payload),
                Err(McpParseError::MissingToolName)
            );
        }
    }

    #[test]
    fn rejects_json_rpc_batch_arrays() {
        let non_empty_batch = br#"[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"tools/list"}]"#;
        let empty_batch = br#"[]"#;
        assert_eq!(
            classify_mcp_payload(non_empty_batch),
            Err(McpParseError::BatchUnsupported)
        );
        assert_eq!(
            classify_mcp_payload(empty_batch),
            Err(McpParseError::BatchUnsupported)
        );
    }

    #[test]
    fn rejects_invalid_json_structure_version_and_unknown_methods() {
        assert_eq!(
            classify_mcp_payload(b"{not-json"),
            Err(McpParseError::InvalidJson)
        );
        assert_eq!(
            classify_mcp_payload(br#""just-a-string""#),
            Err(McpParseError::InvalidStructure)
        );
        assert_eq!(
            classify_mcp_payload(br#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#),
            Err(McpParseError::InvalidJsonRpcVersion)
        );
        assert_eq!(
            classify_mcp_payload(br#"{"jsonrpc":"2.0","id":1,"method":"   "}"#),
            Err(McpParseError::MissingMethod)
        );
        assert_eq!(
            classify_mcp_payload(br#"{"jsonrpc":"2.0","id":1,"method":"resources/read"}"#),
            Err(McpParseError::UnsupportedMethod(
                "resources/read".to_owned()
            ))
        );
    }
}
