mod config;
mod db;
mod firewall;
mod forwarder;
mod handlers;
mod rpc;
mod ssrf;

use std::time::Duration;

use axum::extract::DefaultBodyLimit;
use axum::routing::{any, get, post};
use axum::Router;
use tower_http::trace::TraceLayer;
use tracing_subscriber::EnvFilter;

use crate::config::ProxyConfig;
use crate::db::ProxyDb;
use crate::forwarder::MAX_BODY_BYTES;
use crate::handlers::{healthz, mcp_handler, rest_root_handler, rest_subpath_handler, AppState};
use crate::rpc::ReadOnlyRpcClient;

fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/p/{slug}", any(rest_root_handler))
        .route("/p/{slug}/{*rest}", any(rest_subpath_handler))
        .route("/mcp/{slug}", post(mcp_handler))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let config = ProxyConfig::from_env().expect("invalid proxy configuration");

    if config.allow_local_upstream {
        tracing::warn!(
            service = "pay402-proxy",
            "PAY402_ALLOW_LOCAL_UPSTREAM=true is enabled; loopback upstreams are permitted for local dev/testing ONLY"
        );
    }

    let db = ProxyDb::connect(&config.database_url)
        .await
        .expect("failed to connect proxy to PostgreSQL");

    let redis_client =
        redis::Client::open(config.redis_url.as_str()).expect("invalid REDIS_URL for proxy");
    let redis = redis::aio::ConnectionManager::new(redis_client)
        .await
        .expect("failed to connect proxy to Redis");

    let rpc = ReadOnlyRpcClient::new(
        config.rpc_url.clone(),
        Duration::from_secs(config.rpc_timeout_secs),
    )
    .expect("failed to initialize read-only RPC client");

    let bind_addr = config.bind_addr;
    tracing::info!(
        service = "pay402-proxy",
        protocol = pay402_core::PROTOCOL_VERSION,
        %bind_addr,
        chain_id = config.chain_id,
        network = %config.network,
        allow_local_upstream = config.allow_local_upstream,
        require_agent_policy = config.require_agent_policy,
        "starting Pay402 reverse proxy"
    );

    let state = AppState {
        config,
        db,
        redis,
        rpc,
    };

    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .expect("failed to bind proxy listener");

    axum::serve(listener, build_router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("proxy server exited with error");
}

#[cfg(test)]
mod tests {
    use crate::handlers::health_payload;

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
