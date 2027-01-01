use std::collections::BTreeMap;
use std::sync::Mutex;

use axum::extract::State;
use axum::http::header::CONTENT_TYPE;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use std::sync::Arc;

use crate::handlers::health_payload;

const PROMETHEUS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

#[derive(Default)]
struct ProxyMetricCounters {
    requests_total: BTreeMap<(String, u16), u64>,
    firewall_blocks_total: BTreeMap<String, u64>,
    beta_cap_blocks_total: BTreeMap<String, u64>,
}

/// Thread-safe Prometheus counter registry for `pay402-proxy`.
/// Strictly integer counters (zero floating-point).
#[derive(Default)]
pub struct ProxyMetrics {
    inner: Mutex<ProxyMetricCounters>,
}

impl ProxyMetrics {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_request(&self, protocol: &str, status: u16) {
        if let Ok(mut guard) = self.inner.lock() {
            let entry = guard
                .requests_total
                .entry((protocol.to_owned(), status))
                .or_insert(0);
            *entry = entry.saturating_add(1);
        }
    }

    pub fn record_firewall_block(&self, reason: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            let entry = guard
                .firewall_blocks_total
                .entry(reason.to_owned())
                .or_insert(0);
            *entry = entry.saturating_add(1);
        }
    }

    pub fn record_beta_cap_block(&self, reason: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            let entry = guard
                .beta_cap_blocks_total
                .entry(reason.to_owned())
                .or_insert(0);
            *entry = entry.saturating_add(1);
        }
    }

    pub fn render_prometheus(&self) -> String {
        let mut out = String::with_capacity(512);
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());

        out.push_str(
            "# HELP pay402_proxy_requests_total Total HTTP requests handled by pay402-proxy.\n",
        );
        out.push_str("# TYPE pay402_proxy_requests_total counter\n");
        for ((protocol, status), count) in &guard.requests_total {
            out.push_str(&format!(
                "pay402_proxy_requests_total{{protocol=\"{}\",status=\"{}\"}} {}\n",
                escape_label(protocol),
                status,
                count
            ));
        }

        out.push_str("# HELP pay402_proxy_firewall_blocks_total Total requests blocked by agent wallet firewall.\n");
        out.push_str("# TYPE pay402_proxy_firewall_blocks_total counter\n");
        for (reason, count) in &guard.firewall_blocks_total {
            out.push_str(&format!(
                "pay402_proxy_firewall_blocks_total{{reason=\"{}\"}} {}\n",
                escape_label(reason),
                count
            ));
        }

        out.push_str("# HELP pay402_proxy_beta_cap_blocks_total Total requests blocked by global pause or capped beta limits.\n");
        out.push_str("# TYPE pay402_proxy_beta_cap_blocks_total counter\n");
        for (reason, count) in &guard.beta_cap_blocks_total {
            out.push_str(&format!(
                "pay402_proxy_beta_cap_blocks_total{{reason=\"{}\"}} {}\n",
                escape_label(reason),
                count
            ));
        }

        out
    }
}

fn escape_label(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('\n', "\\n")
        .replace('"', "\\\"")
}

async fn metrics_handler(State(metrics): State<Arc<ProxyMetrics>>) -> Response {
    (
        StatusCode::OK,
        [(CONTENT_TYPE, PROMETHEUS_CONTENT_TYPE)],
        metrics.render_prometheus(),
    )
        .into_response()
}

async fn internal_healthz() -> impl IntoResponse {
    Json(health_payload())
}

/// Builds the strictly internal metrics/health router.
/// NEVER mount this router on the public proxy listener.
pub fn build_metrics_router(metrics: Arc<ProxyMetrics>) -> Router {
    Router::new()
        .route("/metrics", get(metrics_handler))
        .route("/healthz", get(internal_healthz))
        .with_state(metrics)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_expected_prometheus_metrics() {
        let m = ProxyMetrics::new();
        m.record_request("rest", 200);
        m.record_request("rest", 200);
        m.record_request("mcp", 402);
        m.record_firewall_block("DAILY_LIMIT_EXCEEDED");
        m.record_beta_cap_block("GATEWAY_PAUSED");

        let body = m.render_prometheus();
        assert!(body.contains("pay402_proxy_requests_total{protocol=\"rest\",status=\"200\"} 2"));
        assert!(body.contains("pay402_proxy_requests_total{protocol=\"mcp\",status=\"402\"} 1"));
        assert!(
            body.contains("pay402_proxy_firewall_blocks_total{reason=\"DAILY_LIMIT_EXCEEDED\"} 1")
        );
        assert!(body.contains("pay402_proxy_beta_cap_blocks_total{reason=\"GATEWAY_PAUSED\"} 1"));
    }
}
