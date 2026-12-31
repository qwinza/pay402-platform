use std::collections::BTreeMap;
use std::env;
use std::net::SocketAddr;
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use tracing_subscriber::EnvFilter;

async fn healthz() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "service": "mock-upstream"
    }))
}

fn headers_to_map(headers: &HeaderMap) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (name, value) in headers {
        let key = name.as_str().to_ascii_lowercase();
        let val = value.to_str().unwrap_or("<non-utf8>").to_owned();
        map.insert(key, val);
    }
    map
}

async fn echo_handler(method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Json<Value> {
    let body_text = String::from_utf8_lossy(&body).to_string();
    Json(json!({
        "ok": true,
        "method": method.as_str(),
        "path": uri.path_and_query().map(|pq| pq.as_str()).unwrap_or_else(|| uri.path()),
        "headers": headers_to_map(&headers),
        "body": body_text,
    }))
}

async fn mcp_handler(headers: HeaderMap, body: Bytes) -> (StatusCode, Json<Value>) {
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": "Parse error" }
                })),
            );
        }
    };

    let id = parsed.get("id").cloned().unwrap_or(Value::Null);
    let method = parsed
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();

    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "serverInfo": { "name": "mock-upstream-mcp", "version": "1.0.0" },
            "capabilities": { "tools": {} }
        }),
        "ping" => json!({}),
        "tools/list" => json!({
            "tools": [
                {
                    "name": "weather_lookup",
                    "description": "Returns mock weather information (paid tool)."
                }
            ]
        }),
        "tools/call" => {
            let tool = parsed
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            json!({
                "content": [
                    {
                        "type": "text",
                        "text": format!("sunny 28C for tool {tool}")
                    }
                ],
                "headers": headers_to_map(&headers),
            })
        }
        other => {
            return (
                StatusCode::OK,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": format!("Method not found: {other}") }
                })),
            );
        }
    };

    (
        StatusCode::OK,
        Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        })),
    )
}

async fn fail_500_handler() -> (StatusCode, Json<Value>) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({
            "error": "simulated upstream 500 failure"
        })),
    )
}

async fn slow_handler() -> Json<Value> {
    let delay_ms: u64 = env::var("MOCK_SLOW_DELAY_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(30_000);
    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    Json(json!({ "ok": true, "delayedMs": delay_ms }))
}

fn build_router() -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/api/data", any(echo_handler))
        .route("/inspect-headers", any(echo_handler))
        .route("/mcp", post(mcp_handler))
        .route("/fail-500", any(fail_500_handler))
        .route("/slow", any(slow_handler))
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let bind_addr: SocketAddr = env::var("MOCK_UPSTREAM_BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:9090".to_owned())
        .parse()
        .expect("MOCK_UPSTREAM_BIND_ADDR must be a valid socket address");

    tracing::info!(service = "mock-upstream", %bind_addr, "starting mock upstream server");

    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .expect("failed to bind mock-upstream listener");

    axum::serve(listener, build_router())
        .await
        .expect("mock-upstream exited with error");
}
