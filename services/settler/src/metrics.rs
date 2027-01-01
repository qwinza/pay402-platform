use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::extract::State;
use axum::http::header::CONTENT_TYPE;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;

const PROMETHEUS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

/// Thread-safe Prometheus counter registry for `pay402-settler`.
/// Strictly integer counters (zero floating-point).
#[derive(Default)]
pub struct SettlerMetrics {
    settled: AtomicU64,
    retrying: AtomicU64,
    dlq: AtomicU64,
}

impl SettlerMetrics {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn inc_settled(&self) {
        self.settled.fetch_add(1, Ordering::Relaxed);
    }

    pub fn inc_retrying(&self) {
        self.retrying.fetch_add(1, Ordering::Relaxed);
    }

    pub fn inc_dlq(&self) {
        self.dlq.fetch_add(1, Ordering::Relaxed);
    }

    pub fn render_prometheus(&self) -> String {
        format!(
            "# HELP pay402_settler_tx_total Total settlement outcomes processed by pay402-settler.\n\
             # TYPE pay402_settler_tx_total counter\n\
             pay402_settler_tx_total{{outcome=\"settled\"}} {}\n\
             pay402_settler_tx_total{{outcome=\"retrying\"}} {}\n\
             pay402_settler_tx_total{{outcome=\"dlq\"}} {}\n",
            self.settled.load(Ordering::Relaxed),
            self.retrying.load(Ordering::Relaxed),
            self.dlq.load(Ordering::Relaxed),
        )
    }
}

#[derive(Serialize)]
struct SettlerHealth {
    status: &'static str,
    service: &'static str,
}

async fn metrics_handler(State(metrics): State<Arc<SettlerMetrics>>) -> Response {
    (
        StatusCode::OK,
        [(CONTENT_TYPE, PROMETHEUS_CONTENT_TYPE)],
        metrics.render_prometheus(),
    )
        .into_response()
}

async fn healthz_handler() -> Json<SettlerHealth> {
    Json(SettlerHealth {
        status: "ok",
        service: "pay402-settler",
    })
}

/// Builds the strictly internal metrics/health router for `pay402-settler`.
pub fn build_metrics_router(metrics: Arc<SettlerMetrics>) -> Router {
    Router::new()
        .route("/metrics", get(metrics_handler))
        .route("/healthz", get(healthz_handler))
        .with_state(metrics)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_expected_settler_metrics() {
        let m = SettlerMetrics::new();
        m.inc_settled();
        m.inc_settled();
        m.inc_retrying();
        m.inc_dlq();
        let body = m.render_prometheus();
        assert!(body.contains("pay402_settler_tx_total{outcome=\"settled\"} 2"));
        assert!(body.contains("pay402_settler_tx_total{outcome=\"retrying\"} 1"));
        assert!(body.contains("pay402_settler_tx_total{outcome=\"dlq\"} 1"));
    }
}

