mod config;
mod db;
mod firewall;
mod forwarder;
mod handlers;
mod metrics;
mod rpc;
mod ssrf;

use std::sync::Arc;
use std::time::Duration;

use axum::extract::DefaultBodyLimit;
use axum::routing::{any, get, post};
use axum::Router;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio::net::TcpListener;
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;
use tracing_subscriber::EnvFilter;

use crate::config::ProxyConfig;
use crate::db::ProxyDb;
use crate::forwarder::MAX_BODY_BYTES;
use crate::handlers::{healthz, mcp_handler, rest_root_handler, rest_subpath_handler, AppState};
use crate::metrics::{build_metrics_router, ProxyMetrics};
use crate::rpc::ReadOnlyRpcClient;
use crate::ssrf::build_ssrf_client;

fn derive_healthcheck_url() -> String {
    if let Ok(explicit) = std::env::var("HEALTHCHECK_URL") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    let bind_raw = std::env::var("PROXY_BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".to_owned());
    let normalized = bind_raw
        .trim()
        .replace("0.0.0.0:", "127.0.0.1:")
        .replace("[::]:", "127.0.0.1:");
    format!("http://{normalized}/healthz")
}

async fn run_healthcheck() -> i32 {
    let url = derive_healthcheck_url();
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
    {
        Ok(c) => c,
        Err(_) => return 1,
    };
    match client.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => 0,
        _ => 1,
    }
}

fn build_router(state: AppState) -> Router {
    let req_timeout = Duration::from_secs(state.config.http_request_timeout_secs);
    Router::new()
        .route("/healthz", get(healthz))
        .route("/p/{slug}", any(rest_root_handler))
        .route("/p/{slug}/{*rest}", any(rest_subpath_handler))
        .route("/mcp/{slug}", post(mcp_handler))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            axum::http::StatusCode::GATEWAY_TIMEOUT,
            req_timeout,
        ))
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

/// Serves an Axum `Router` over HTTP/1.1 with strict Slowloris protections:
/// header read timeout, max header count, max buffer size, and graceful shutdown.
async fn serve_hardened_http1(
    listener: TcpListener,
    app: Router,
    header_read_timeout: Duration,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) {
    tokio::pin!(shutdown);
    let mut http_builder = http1::Builder::new();
    http_builder
        .timer(TokioTimer::new())
        .header_read_timeout(header_read_timeout)
        .max_headers(100)
        .max_buf_size(64 * 1024)
        .keep_alive(true);

    loop {
        tokio::select! {
            _ = &mut shutdown => {
                tracing::info!(service = "pay402-proxy", "shutdown signal received; stopping listener");
                break;
            }
            accepted = listener.accept() => {
                let (stream, remote_addr) = match accepted {
                    Ok(pair) => pair,
                    Err(err) => {
                        tracing::warn!(error = %err, "failed to accept TCP connection");
                        continue;
                    }
                };
                let _ = stream.set_nodelay(true);
                let service = TowerToHyperService::new(app.clone());
                let builder = http_builder.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    if let Err(err) = builder.serve_connection(io, service).await {
                        tracing::debug!(%remote_addr, error = %err, "connection closed");
                    }
                });
            }
        }
    }
}

#[tokio::main]
async fn main() {
    if std::env::args().any(|arg| arg == "--healthcheck") {
        std::process::exit(run_healthcheck().await);
    }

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

    let db = ProxyDb::connect(
        &config.database_url,
        Duration::from_millis(config.route_cache_ttl_ms),
    )
    .await
    .expect("failed to connect proxy to PostgreSQL");

    let redis_client =
        redis::Client::open(config.redis_url.as_str()).expect("invalid REDIS_URL for proxy");
    let redis_cfg = redis::aio::ConnectionManagerConfig::new()
        .set_connection_timeout(Duration::from_secs(2))
        .set_response_timeout(Duration::from_secs(2))
        .set_number_of_retries(1);
    let redis = redis::aio::ConnectionManager::new_with_config(redis_client, redis_cfg)
        .await
        .expect("failed to connect proxy to Redis");

    let rpc = ReadOnlyRpcClient::new(
        config.rpc_url.clone(),
        Duration::from_secs(config.rpc_timeout_secs),
    )
    .expect("failed to initialize read-only RPC client");

    let http_client = build_ssrf_client(
        config.allow_local_upstream,
        Duration::from_secs(config.upstream_connect_timeout_secs),
        Duration::from_secs(config.upstream_timeout_secs),
    )
    .expect("failed to build SSRF-guarded HTTP client");

    let bind_addr = config.bind_addr;
    let metrics_bind_addr = config.metrics_bind_addr;
    let header_read_timeout = Duration::from_secs(config.http_header_read_timeout_secs);
    let metrics = Arc::new(ProxyMetrics::new());

    tracing::info!(
        service = "pay402-proxy",
        protocol = pay402_core::PROTOCOL_VERSION,
        %bind_addr,
        metrics_bind_addr = ?metrics_bind_addr,
        chain_id = config.chain_id,
        network = %config.network,
        allow_local_upstream = config.allow_local_upstream,
        require_agent_policy = config.require_agent_policy,
        beta_max_per_tx_micro_usdc = config.beta_max_per_tx_micro_usdc,
        beta_global_daily_cap_micro_usdc = config.beta_global_daily_cap_micro_usdc,
        header_read_timeout_secs = config.http_header_read_timeout_secs,
        request_timeout_secs = config.http_request_timeout_secs,
        route_cache_ttl_ms = config.route_cache_ttl_ms,
        "starting Pay402 reverse proxy"
    );

    let state = AppState {
        config,
        db,
        redis,
        rpc,
        http_client,
        metrics: metrics.clone(),
    };

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let mut metrics_task = None;
    if let Some(m_addr) = metrics_bind_addr {
        let m_listener = TcpListener::bind(m_addr)
            .await
            .expect("failed to bind proxy internal metrics listener");
        let m_router = build_metrics_router(metrics);
        let mut m_rx = shutdown_rx.clone();
        tracing::info!(service = "pay402-proxy", %m_addr, "starting internal Prometheus /metrics listener");
        metrics_task = Some(tokio::spawn(async move {
            let _ = axum::serve(m_listener, m_router)
                .with_graceful_shutdown(async move {
                    let _ = m_rx.changed().await;
                })
                .await;
        }));
    }

    let listener = TcpListener::bind(bind_addr)
        .await
        .expect("failed to bind proxy listener");

    serve_hardened_http1(
        listener,
        build_router(state),
        header_read_timeout,
        async move {
            shutdown_signal().await;
            let _ = shutdown_tx.send(true);
        },
    )
    .await;

    if let Some(task) = metrics_task {
        let _ = task.await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::health_payload;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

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

    #[tokio::test]
    async fn slowloris_incomplete_headers_disconnected_within_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let app = Router::new().route("/healthz", get(healthz));
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();

        let server = tokio::spawn(async move {
            serve_hardened_http1(listener, app, Duration::from_millis(500), async move {
                let _ = rx.await;
            })
            .await;
        });

        let mut sock = TcpStream::connect(addr).await.expect("connect");
        // Send incomplete HTTP/1.1 headers (no terminating CRLFCRLF).
        sock.write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n")
            .await
            .expect("write partial headers");

        let mut buf = [0u8; 256];
        let read_res = tokio::time::timeout(Duration::from_secs(2), sock.read(&mut buf))
            .await
            .expect("server must close slowloris connection before 2s");
        match read_res {
            Ok(0) | Err(_) => {}
            Ok(n) => {
                let text = String::from_utf8_lossy(&buf[..n]);
                assert!(
                    text.contains("408") || text.is_empty(),
                    "unexpected response to slowloris: {text}"
                );
            }
        }

        let _ = tx.send(());
        let _ = server.await;
    }
}
