use std::env;
use std::net::SocketAddr;

use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct HealthResponse {
    status: &'static str,
    service: &'static str,
}

fn health_payload() -> HealthResponse {
    HealthResponse {
        status: "ok",
        service: "pay402-proxy",
    }
}

async fn healthz() -> Json<HealthResponse> {
    Json(health_payload())
}

fn build_router() -> Router {
    Router::new().route("/healthz", get(healthz))
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let bind_addr: SocketAddr = env::var("PROXY_BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8080".to_owned())
        .parse()
        .expect("PROXY_BIND_ADDR must be a valid socket address");

    tracing::info!(
        service = "pay402-proxy",
        protocol = pay402_core::PROTOCOL_VERSION,
        %bind_addr,
        "starting proxy healthcheck server"
    );

    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .expect("failed to bind proxy listener");

    axum::serve(listener, build_router())
        .await
        .expect("proxy server exited with error");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn healthz_payload_matches_spec() {
        let json = serde_json::to_value(health_payload()).expect("serialize health payload");
        assert_eq!(
            json,
            serde_json::json!({
                "status": "ok",
                "service": "pay402-proxy"
            })
        );
    }
}
