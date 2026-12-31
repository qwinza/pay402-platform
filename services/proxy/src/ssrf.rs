use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::redirect::Policy;
use reqwest::Client;
use thiserror::Error;
use url::{Host, Url};

const BLOCKED_METADATA_HOSTS: &[&str] = &["metadata.google.internal", "metadata.goog", "metadata"];

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SsrfError {
    #[error("invalid URL syntax: {0}")]
    InvalidUrl(String),
    #[error("disallowed URL scheme: {0}")]
    InvalidScheme(String),
    #[error("URL must not contain userinfo")]
    UserInfoDisallowed,
    #[error("URL is missing a host")]
    MissingHost,
    #[error("non-canonical or obfuscated IPv4 host notation blocked: {0}")]
    ObfuscatedIp(String),
    #[error("blocked hostname {host}: {reason}")]
    BlockedHost { host: String, reason: &'static str },
    #[error("blocked IP address {ip}: {reason}")]
    BlockedIp { ip: IpAddr, reason: &'static str },
    #[error("DNS resolution failed for host {host}: {reason}")]
    DnsResolutionFailed { host: String, reason: String },
    #[error("DNS resolution returned no addresses for host {0}")]
    NoAddresses(String),
    #[error("failed to build HTTP client: {0}")]
    ClientBuild(String),
}

/// Validates a single IP address against SSRF deny-lists.
///
/// Loopback (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/104`) is blocked by default
/// and only permitted when `allow_local == true` (for local tests/dev).
pub fn validate_ip(ip: IpAddr, allow_local: bool) -> Result<(), SsrfError> {
    match ip {
        IpAddr::V4(v4) => validate_ipv4(v4, ip, allow_local),
        IpAddr::V6(v6) => validate_ipv6(v6, ip, allow_local),
    }
}

fn validate_ipv4(v4: Ipv4Addr, original: IpAddr, allow_local: bool) -> Result<(), SsrfError> {
    let o = v4.octets();

    // 127.0.0.0/8 — loopback
    if v4.is_loopback() {
        return if allow_local {
            Ok(())
        } else {
            Err(SsrfError::BlockedIp {
                ip: original,
                reason: "loopback address",
            })
        };
    }

    // 0.0.0.0/8 — unspecified / "this" network
    if o[0] == 0 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "unspecified network 0.0.0.0/8",
        });
    }
    // 10.0.0.0/8 — RFC 1918 private
    if o[0] == 10 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "private network 10.0.0.0/8",
        });
    }
    // 100.64.0.0/10 — CGNAT (RFC 6598)
    if o[0] == 100 && (64..=127).contains(&o[1]) {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "CGNAT range 100.64.0.0/10",
        });
    }
    // 169.254.0.0/16 — link-local & cloud metadata (169.254.169.254)
    if o[0] == 169 && o[1] == 254 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "link-local/metadata range 169.254.0.0/16",
        });
    }
    // 172.16.0.0/12 — RFC 1918 private
    if o[0] == 172 && (16..=31).contains(&o[1]) {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "private network 172.16.0.0/12",
        });
    }
    // 192.0.0.0/24 — IETF protocol assignments
    if o[0] == 192 && o[1] == 0 && o[2] == 0 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "protocol assignment range 192.0.0.0/24",
        });
    }
    // 192.0.2.0/24 — TEST-NET-1
    if o[0] == 192 && o[1] == 0 && o[2] == 2 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "TEST-NET-1 192.0.2.0/24",
        });
    }
    // 192.168.0.0/16 — RFC 1918 private
    if o[0] == 192 && o[1] == 168 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "private network 192.168.0.0/16",
        });
    }
    // 198.18.0.0/15 — benchmarking
    if o[0] == 198 && (18..=19).contains(&o[1]) {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "benchmark range 198.18.0.0/15",
        });
    }
    // 198.51.100.0/24 — TEST-NET-2
    if o[0] == 198 && o[1] == 51 && o[2] == 100 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "TEST-NET-2 198.51.100.0/24",
        });
    }
    // 203.0.113.0/24 — TEST-NET-3
    if o[0] == 203 && o[1] == 0 && o[2] == 113 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "TEST-NET-3 203.0.113.0/24",
        });
    }
    // 224.0.0.0/4 — multicast
    if v4.is_multicast() {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "multicast range 224.0.0.0/4",
        });
    }
    // 240.0.0.0/4 — reserved & broadcast
    if o[0] >= 240 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "reserved range 240.0.0.0/4",
        });
    }

    Ok(())
}

fn validate_ipv6(v6: Ipv6Addr, original: IpAddr, allow_local: bool) -> Result<(), SsrfError> {
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return validate_ipv4(mapped, original, allow_local);
    }

    // NAT64 well-known prefix (64:ff9b::/96)
    let segs = v6.segments();
    if segs[0] == 0x0064
        && segs[1] == 0xff9b
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0
    {
        let embedded = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return validate_ipv4(embedded, original, allow_local);
    }

    // ::/128 — unspecified
    if v6.is_unspecified() {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "unspecified IPv6 address ::",
        });
    }
    // ::1/128 — loopback
    if v6.is_loopback() {
        return if allow_local {
            Ok(())
        } else {
            Err(SsrfError::BlockedIp {
                ip: original,
                reason: "IPv6 loopback ::1",
            })
        };
    }
    // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
    if segs[0] == 0 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0 && segs[4] == 0 && segs[5] == 0
    {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "deprecated IPv4-compatible IPv6 address",
        });
    }
    // fc00::/7 — Unique Local Address (ULA)
    if (segs[0] & 0xfe00) == 0xfc00 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "IPv6 ULA fc00::/7",
        });
    }
    // fe80::/10 — link-local
    if (segs[0] & 0xffc0) == 0xfe80 {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "IPv6 link-local fe80::/10",
        });
    }
    // ff00::/8 — multicast
    if v6.is_multicast() {
        return Err(SsrfError::BlockedIp {
            ip: original,
            reason: "IPv6 multicast ff00::/8",
        });
    }

    Ok(())
}

/// Validates a domain hostname against cloud metadata, `.internal`, and `localhost` rules
/// after normalizing trailing dots.
pub fn validate_hostname(raw_domain: &str, allow_local: bool) -> Result<(), SsrfError> {
    let normalized = raw_domain.trim().trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return Err(SsrfError::MissingHost);
    }

    if BLOCKED_METADATA_HOSTS.contains(&normalized.as_str()) || normalized.ends_with(".internal") {
        return Err(SsrfError::BlockedHost {
            host: normalized,
            reason: "cloud metadata or internal hostname",
        });
    }

    if normalized == "localhost" || normalized.ends_with(".localhost") {
        if allow_local {
            return Ok(());
        }
        return Err(SsrfError::BlockedHost {
            host: normalized,
            reason: "localhost hostname blocked",
        });
    }

    // Catch IP literals with trailing dots (e.g. `127.0.0.1.`, `169.254.169.254.`).
    if let Ok(ip) = IpAddr::from_str(&normalized) {
        return validate_ip(ip, allow_local);
    }

    Ok(())
}

/// Extracts the raw host portion from a URL authority string BEFORE WHATWG normalization.
fn extract_raw_authority_host(raw: &str) -> Option<&str> {
    let after_scheme = raw.trim().split_once("://")?.1;
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(after_scheme);
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, hp)| hp)
        .trim();
    if host_port.is_empty() {
        return None;
    }
    if host_port.starts_with('[') {
        let end = host_port.find(']')?;
        return Some(&host_port[1..end]);
    }
    Some(host_port.split(':').next().unwrap_or(host_port))
}

fn is_canonical_ipv4_dotted_quad(raw_host: &str) -> bool {
    let stripped = raw_host.trim_end_matches('.');
    let mut parts = stripped.split('.');
    let mut count = 0usize;
    for part in parts.by_ref() {
        count += 1;
        if count > 4 || part.is_empty() || part.len() > 3 {
            return false;
        }
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        // Reject octal / leading-zero octets (e.g. `0177.0.0.1`).
        if part.len() > 1 && part.starts_with('0') {
            return false;
        }
        if part.parse::<u8>().is_err() {
            return false;
        }
    }
    count == 4
}

/// Validates URL scheme and userinfo before DNS resolution.
pub fn validate_url_syntax(url: &Url) -> Result<(), SsrfError> {
    match url.scheme() {
        "http" | "https" => {}
        other => return Err(SsrfError::InvalidScheme(other.to_owned())),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(SsrfError::UserInfoDisallowed);
    }
    if url.host().is_none() {
        return Err(SsrfError::MissingHost);
    }
    Ok(())
}

/// Validates a raw URL string against SSRF rules including non-canonical/obfuscated IPv4
/// forms (decimal `2130706433`, hex `0x7f000001`, octal `0177.0.0.1`, shorthand `127.1`),
/// trailing dots, metadata hostnames, and blocked IP ranges.
pub fn validate_upstream_url_str(raw: &str, allow_local: bool) -> Result<Url, SsrfError> {
    let url = Url::parse(raw.trim()).map_err(|e| SsrfError::InvalidUrl(e.to_string()))?;
    validate_url_syntax(&url)?;

    let raw_host = extract_raw_authority_host(raw).ok_or(SsrfError::MissingHost)?;
    let raw_host_clean = raw_host.trim_end_matches('.').to_ascii_lowercase();

    match url.host().ok_or(SsrfError::MissingHost)? {
        Host::Ipv4(v4) => {
            if !is_canonical_ipv4_dotted_quad(&raw_host_clean) {
                return Err(SsrfError::ObfuscatedIp(raw_host_clean));
            }
            validate_ip(IpAddr::V4(v4), allow_local)?;
        }
        Host::Ipv6(v6) => {
            validate_ip(IpAddr::V6(v6), allow_local)?;
        }
        Host::Domain(domain) => {
            validate_hostname(domain, allow_local)?;
        }
    }

    Ok(url)
}

/// Custom DNS resolver attached to the pooled `reqwest::Client`.
/// Validates EVERY resolved IP address against SSRF deny-lists before connection establishment,
/// defending against DNS rebinding and dual-homed private/metadata records.
#[derive(Debug, Clone)]
struct SsrfDnsResolver {
    allow_local: bool,
}

impl Resolve for SsrfDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let allow_local = self.allow_local;
        let host = name.as_str().to_owned();
        Box::pin(async move {
            if let Err(err) = validate_hostname(&host, allow_local) {
                return Err(Box::new(err) as Box<dyn std::error::Error + Send + Sync>);
            }

            let lookup_host = host.trim_end_matches('.');
            let resolved: Vec<SocketAddr> = tokio::net::lookup_host((lookup_host, 0))
                .await
                .map_err(|e| {
                    Box::new(SsrfError::DnsResolutionFailed {
                        host: host.clone(),
                        reason: e.to_string(),
                    }) as Box<dyn std::error::Error + Send + Sync>
                })?
                .collect();

            if resolved.is_empty() {
                return Err(Box::new(SsrfError::NoAddresses(host))
                    as Box<dyn std::error::Error + Send + Sync>);
            }

            for addr in &resolved {
                if let Err(err) = validate_ip(addr.ip(), allow_local) {
                    return Err(Box::new(err) as Box<dyn std::error::Error + Send + Sync>);
                }
            }

            let addrs: Addrs = Box::new(resolved.into_iter());
            Ok(addrs)
        })
    }
}

/// Builds a shared, pooled, redirect-disabled `reqwest::Client` protected by [`SsrfDnsResolver`].
pub fn build_ssrf_client(
    allow_local: bool,
    connect_timeout: Duration,
    request_timeout: Duration,
) -> Result<Client, SsrfError> {
    Client::builder()
        .redirect(Policy::none())
        .connect_timeout(connect_timeout)
        .timeout(request_timeout)
        .pool_max_idle_per_host(64)
        .dns_resolver(Arc::new(SsrfDnsResolver { allow_local }))
        .build()
        .map_err(|e| SsrfError::ClientBuild(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_mode_blocks_all_private_loopback_metadata_and_mapped_ips() {
        let blocked = [
            "127.0.0.1",
            "127.255.255.254",
            "169.254.169.254",
            "169.254.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.1",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "240.0.0.1",
            "::",
            "::1",
            "fc00::1",
            "fd12:3456:789a::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:10.0.0.1",
            "::ffff:192.168.1.1",
            "64:ff9b::127.0.0.1",
            "64:ff9b::169.254.169.254",
        ];

        for raw in blocked {
            let ip = IpAddr::from_str(raw).expect("valid ip literal");
            assert!(
                validate_ip(ip, false).is_err(),
                "expected {raw} to be blocked in default mode"
            );
        }
    }

    #[test]
    fn blocks_obfuscated_ips_trailing_dots_metadata_hosts_and_schemes() {
        let blocked_urls = [
            "http://2130706433/secret",
            "http://0x7f000001/secret",
            "http://0177.0.0.1/secret",
            "http://127.1/secret",
            "http://127.0.0.1./secret",
            "http://169.254.169.254./latest/meta-data/",
            "http://localhost./api",
            "http://metadata.google.internal./computeMetadata/v1/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://[::ffff:127.0.0.1]/admin",
            "http://[::1]/admin",
            "http://0.0.0.0/",
            "http://10.0.0.1/",
            "http://172.16.0.1/",
            "http://192.168.1.1/",
            "http://100.64.0.1/",
            "file:///etc/passwd",
            "gopher://127.0.0.1:6379",
            "ftp://example.com/file",
            "http://user:pass@example.com/",
        ];

        for raw in blocked_urls {
            assert!(
                validate_upstream_url_str(raw, false).is_err(),
                "expected {raw} to be blocked in default mode"
            );
        }

        // Obfuscated IPv4 and metadata hosts remain blocked even when allow_local=true.
        for raw in [
            "http://2130706433/",
            "http://0x7f000001/",
            "http://0177.0.0.1/",
            "http://127.1/",
            "http://169.254.169.254./latest/meta-data/",
            "http://metadata.google.internal./",
        ] {
            assert!(
                validate_upstream_url_str(raw, true).is_err(),
                "expected {raw} to remain blocked even when allow_local=true"
            );
        }
    }

    #[test]
    fn allows_public_ips_and_canonical_local_when_enabled() {
        let allowed = [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "2606:2800:220:1:248:1893:25c8:1946",
        ];
        for raw in allowed {
            let ip = IpAddr::from_str(raw).expect("valid ip");
            assert!(
                validate_ip(ip, false).is_ok(),
                "expected {raw} to be allowed"
            );
        }

        assert!(validate_upstream_url_str("https://example.com/api", false).is_ok());
        assert!(validate_upstream_url_str("http://127.0.0.1:19090/mcp", true).is_ok());
        assert!(validate_upstream_url_str("http://[::1]:19090/mcp", true).is_ok());
        assert!(validate_upstream_url_str("http://localhost:19090/mcp", true).is_ok());
        assert!(validate_ip(IpAddr::from_str("127.0.0.1").unwrap(), true).is_ok());
        assert!(validate_ip(IpAddr::from_str("::1").unwrap(), true).is_ok());
        assert!(validate_ip(IpAddr::from_str("::ffff:127.0.0.1").unwrap(), true).is_ok());

        // Metadata and RFC1918 remain blocked even when allow_local=true.
        assert!(validate_ip(IpAddr::from_str("169.254.169.254").unwrap(), true).is_err());
        assert!(validate_ip(IpAddr::from_str("10.0.0.1").unwrap(), true).is_err());
        assert!(validate_ip(IpAddr::from_str("172.16.0.1").unwrap(), true).is_err());
        assert!(validate_ip(IpAddr::from_str("192.168.1.1").unwrap(), true).is_err());
    }
}
