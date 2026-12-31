use std::collections::HashSet;
use std::error::Error as StdError;
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use pay402_core::{
    HEADER_AGENT_POLICY_KEY, HEADER_PAYMENT, HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE,
};
use reqwest::header::HeaderMap as ReqHeaderMap;
use reqwest::Client;
use thiserror::Error;
use url::Url;

use crate::ssrf::{validate_upstream_url_str, SsrfError};

/// Maximum incoming request body size (2 MiB).
pub const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

/// Maximum buffered upstream response body size (16 MiB).
pub const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// Hop-by-hop headers (RFC 9110 §7.6.1) stripped on both request and response.
const HOP_BY_HOP_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
];

#[derive(Debug, Error)]
pub enum ForwardError {
    #[error("invalid upstream URL: {0}")]
    InvalidUpstreamUrl(String),
    #[error("SSRF check blocked upstream target: {0}")]
    SsrfBlocked(#[from] SsrfError),
    #[error("upstream request timed out")]
    Timeout,
    #[error("upstream transport error: {0}")]
    Transport(String),
    #[error("upstream response exceeded maximum size")]
    ResponseTooLarge,
}

#[derive(Debug)]
pub struct UpstreamResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Bytes,
}

/// Safely joins an optional relative path and query string onto `base_upstream`,
/// guaranteeing scheme, host, and port cannot be overridden and rejecting obfuscated/blocked hosts.
pub fn build_target_url(
    base_upstream: &str,
    rest_path: Option<&str>,
    query: Option<&str>,
    allow_local_upstream: bool,
) -> Result<Url, ForwardError> {
    let base = validate_upstream_url_str(base_upstream, allow_local_upstream)?;

    let mut target = base.clone();
    if let Some(rest) = rest_path {
        let cleaned = rest.trim_start_matches('/');
        if !cleaned.is_empty() {
            if cleaned.contains('\\') || cleaned.split('/').any(|seg| seg == "..") {
                return Err(ForwardError::InvalidUpstreamUrl(
                    "path traversal segment rejected".to_owned(),
                ));
            }
            let base_path = base.path().trim_end_matches('/');
            let joined = if base_path.is_empty() {
                format!("/{cleaned}")
            } else {
                format!("{base_path}/{cleaned}")
            };
            target.set_path(&joined);
        }
    }

    if let Some(q) = query {
        if !q.is_empty() {
            target.set_query(Some(q));
        }
    }

    if target.scheme() != base.scheme()
        || target.host_str() != base.host_str()
        || target.port_or_known_default() != base.port_or_known_default()
    {
        return Err(ForwardError::InvalidUpstreamUrl(
            "upstream authority mismatch after path join".to_owned(),
        ));
    }

    Ok(target)
}

/// Strips sensitive Pay402/auth headers, hop-by-hop headers, and client-forged `X-Pay402-*` headers,
/// then injects canonical gateway metadata headers.
pub fn sanitize_request_headers(
    incoming: &HeaderMap,
    request_id_header: &str,
    verified_payer: Option<&str>,
) -> ReqHeaderMap {
    let mut dynamic_hop_by_hop: HashSet<String> = HashSet::new();
    for val in incoming.get_all("connection") {
        if let Ok(s) = val.to_str() {
            for token in s.split(',') {
                let name = token.trim().to_ascii_lowercase();
                if !name.is_empty() {
                    dynamic_hop_by_hop.insert(name);
                }
            }
        }
    }

    let strip_payment = HEADER_PAYMENT.to_ascii_lowercase();
    let strip_policy_key = HEADER_AGENT_POLICY_KEY.to_ascii_lowercase();
    let strip_payment_req = HEADER_PAYMENT_REQUIRED.to_ascii_lowercase();
    let strip_payment_resp = HEADER_PAYMENT_RESPONSE.to_ascii_lowercase();

    let mut out = ReqHeaderMap::new();
    for (name, value) in incoming {
        let lower = name.as_str().to_ascii_lowercase();

        if lower == strip_payment
            || lower == strip_policy_key
            || lower == strip_payment_req
            || lower == strip_payment_resp
            || lower == "authorization"
            || lower == "host"
            || lower == "content-length"
            || lower.starts_with("x-pay402-")
            || HOP_BY_HOP_HEADERS.contains(&lower.as_str())
            || dynamic_hop_by_hop.contains(&lower)
        {
            continue;
        }

        if let (Ok(req_name), Ok(req_val)) = (
            reqwest::header::HeaderName::from_bytes(name.as_str().as_bytes()),
            reqwest::header::HeaderValue::from_bytes(value.as_bytes()),
        ) {
            out.append(req_name, req_val);
        }
    }

    if let Ok(val) = reqwest::header::HeaderValue::from_str(request_id_header) {
        out.insert(
            reqwest::header::HeaderName::from_static("x-pay402-request-id"),
            val,
        );
    }

    if let Some(payer) = verified_payer {
        out.insert(
            reqwest::header::HeaderName::from_static("x-pay402-verified"),
            reqwest::header::HeaderValue::from_static("true"),
        );
        if let Ok(val) = reqwest::header::HeaderValue::from_str(payer) {
            out.insert(
                reqwest::header::HeaderName::from_static("x-pay402-payer"),
                val,
            );
        }
    }

    out
}

fn sanitize_response_headers(incoming: &ReqHeaderMap) -> HeaderMap {
    let strip_payment_resp = HEADER_PAYMENT_RESPONSE.to_ascii_lowercase();
    let strip_fw_remaining = pay402_core::HEADER_FIREWALL_DAILY_REMAINING.to_ascii_lowercase();
    let mut out = HeaderMap::new();
    for (name, value) in incoming {
        let lower = name.as_str().to_ascii_lowercase();
        if lower == "content-length"
            || lower == strip_payment_resp
            || lower == strip_fw_remaining
            || HOP_BY_HOP_HEADERS.contains(&lower.as_str())
        {
            continue;
        }
        if let (Ok(h_name), Ok(h_val)) = (
            HeaderName::from_bytes(name.as_str().as_bytes()),
            HeaderValue::from_bytes(value.as_bytes()),
        ) {
            out.append(h_name, h_val);
        }
    }
    out
}

fn extract_ssrf_error(err: &reqwest::Error) -> Option<SsrfError> {
    let mut cursor: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(source) = cursor {
        if let Some(ssrf) = source.downcast_ref::<SsrfError>() {
            return Some(ssrf.clone());
        }
        cursor = source.source();
    }
    None
}

fn validate_redirect_location(
    base_url: &Url,
    status: StatusCode,
    headers: &HeaderMap,
    allow_local_upstream: bool,
) -> Result<(), ForwardError> {
    if !status.is_redirection() {
        return Ok(());
    }
    let Some(loc_val) = headers.get("location") else {
        return Ok(());
    };
    let Ok(loc_str) = loc_val.to_str() else {
        return Err(ForwardError::SsrfBlocked(SsrfError::InvalidUrl(
            "non-UTF8 redirect Location header".to_owned(),
        )));
    };
    let resolved = if loc_str.contains("://") {
        loc_str.trim().to_owned()
    } else {
        base_url
            .join(loc_str.trim())
            .map_err(|e| ForwardError::SsrfBlocked(SsrfError::InvalidUrl(e.to_string())))?
            .to_string()
    };
    validate_upstream_url_str(&resolved, allow_local_upstream)?;
    Ok(())
}

pub struct ForwardParams<'a> {
    pub http_client: &'a Client,
    pub target_url: &'a Url,
    pub method: &'a Method,
    pub incoming_headers: &'a HeaderMap,
    pub body: Bytes,
    pub request_id_header: &'a str,
    pub verified_payer: Option<&'a str>,
    pub allow_local_upstream: bool,
    pub request_timeout: Duration,
}

/// Forwards a sanitized HTTP request through the pooled, redirect-disabled, DNS-validated client.
pub async fn forward_request(params: ForwardParams<'_>) -> Result<UpstreamResponse, ForwardError> {
    // Re-validate literal URL syntax and IP/hostname invariants prior to dispatch.
    validate_upstream_url_str(params.target_url.as_str(), params.allow_local_upstream)?;

    let req_method = reqwest::Method::from_bytes(params.method.as_str().as_bytes())
        .map_err(|e| ForwardError::Transport(e.to_string()))?;
    let sanitized_headers = sanitize_request_headers(
        params.incoming_headers,
        params.request_id_header,
        params.verified_payer,
    );

    let mut req = params
        .http_client
        .request(req_method, params.target_url.clone())
        .timeout(params.request_timeout)
        .headers(sanitized_headers);
    if !params.body.is_empty() {
        req = req.body(params.body);
    }

    let resp = req.send().await.map_err(|e| {
        if let Some(ssrf) = extract_ssrf_error(&e) {
            ForwardError::SsrfBlocked(ssrf)
        } else if e.is_timeout() {
            ForwardError::Timeout
        } else {
            ForwardError::Transport(e.to_string())
        }
    })?;

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let headers = sanitize_response_headers(resp.headers());

    // Defense-in-depth: proxy never follows redirects (Policy::none()), and also refuses to
    // pass through any 3xx redirect pointing to an SSRF-blocked target (e.g. IMDS).
    validate_redirect_location(
        params.target_url,
        status,
        &headers,
        params.allow_local_upstream,
    )?;

    if let Some(len) = resp.content_length() {
        if len > MAX_RESPONSE_BYTES as u64 {
            return Err(ForwardError::ResponseTooLarge);
        }
    }
    let body = resp.bytes().await.map_err(|e| {
        if e.is_timeout() {
            ForwardError::Timeout
        } else {
            ForwardError::Transport(e.to_string())
        }
    })?;
    if body.len() > MAX_RESPONSE_BYTES {
        return Err(ForwardError::ResponseTooLarge);
    }

    Ok(UpstreamResponse {
        status,
        headers,
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssrf::build_ssrf_client;
    use axum::routing::any;
    use axum::Router;

    #[test]
    fn sanitize_strips_sensitive_and_hop_by_hop_and_forged_headers() {
        let mut incoming = HeaderMap::new();
        incoming.insert("x-payment", HeaderValue::from_static("secret-proof"));
        incoming.insert("x-agent-policy-key", HeaderValue::from_static("secret-key"));
        incoming.insert("x-payment-required", HeaderValue::from_static("spoof"));
        incoming.insert("authorization", HeaderValue::from_static("Bearer secret"));
        incoming.insert("x-pay402-verified", HeaderValue::from_static("true"));
        incoming.insert("x-pay402-payer", HeaderValue::from_static("0xattacker"));
        incoming.insert(
            "connection",
            HeaderValue::from_static("keep-alive, x-custom-hop"),
        );
        incoming.insert("x-custom-hop", HeaderValue::from_static("drop-me"));
        incoming.insert("content-type", HeaderValue::from_static("application/json"));

        let out = sanitize_request_headers(
            &incoming,
            "req_1234",
            Some("0x90f79bf6eb2c4f870365e785982e1f101e93b906"),
        );

        assert!(out.get("x-payment").is_none());
        assert!(out.get("x-agent-policy-key").is_none());
        assert!(out.get("x-payment-required").is_none());
        assert!(out.get("authorization").is_none());
        assert!(out.get("x-custom-hop").is_none());
        assert_eq!(out.get("content-type").unwrap(), "application/json");
        assert_eq!(out.get("x-pay402-request-id").unwrap(), "req_1234");
        assert_eq!(out.get("x-pay402-verified").unwrap(), "true");
        assert_eq!(
            out.get("x-pay402-payer").unwrap(),
            "0x90f79bf6eb2c4f870365e785982e1f101e93b906"
        );
    }

    #[test]
    fn build_target_url_rejects_traversal_and_obfuscated_ssrf() {
        let err = build_target_url("https://api.example.com/v1", Some("../admin"), None, false)
            .unwrap_err();
        assert!(matches!(err, ForwardError::InvalidUpstreamUrl(_)));

        let ssrf_err = build_target_url("http://2130706433/admin", None, None, true).unwrap_err();
        assert!(matches!(ssrf_err, ForwardError::SsrfBlocked(_)));

        let ok = build_target_url(
            "https://api.example.com/v1",
            Some("items/42"),
            Some("a=1"),
            false,
        )
        .expect("valid join");
        assert_eq!(ok.as_str(), "https://api.example.com/v1/items/42?a=1");
    }

    #[tokio::test]
    async fn redirect_302_to_metadata_ip_is_blocked_without_following() {
        let app = Router::new().route(
            "/redirect-ssrf",
            any(|| async {
                (
                    StatusCode::FOUND,
                    [(
                        axum::http::header::LOCATION,
                        "http://169.254.169.254/latest/meta-data/",
                    )],
                    "redirecting",
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = build_ssrf_client(true, Duration::from_secs(2), Duration::from_secs(5))
            .expect("build client");
        let target = Url::parse(&format!("http://{addr}/redirect-ssrf")).expect("url");
        let err = forward_request(ForwardParams {
            http_client: &client,
            target_url: &target,
            method: &Method::GET,
            incoming_headers: &HeaderMap::new(),
            body: Bytes::new(),
            request_id_header: "req_test",
            verified_payer: None,
            allow_local_upstream: true,
            request_timeout: Duration::from_secs(5),
        })
        .await
        .unwrap_err();

        server.abort();
        assert!(matches!(err, ForwardError::SsrfBlocked(_)), "got {err:?}");
    }
}
