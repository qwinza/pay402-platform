use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use reqwest::redirect::Policy;
use reqwest::Client;
use thiserror::Error;
use url::{Host, Url};

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SsrfError {
    #[error("disallowed URL scheme: {0}")]
    InvalidScheme(String),
    #[error("URL must not contain userinfo")]
    UserInfoDisallowed,
    #[error("URL is missing a host")]
    MissingHost,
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

/// Resolves DNS explicitly, validates every returned IP against SSRF rules,
/// and builds a redirect-disabled `reqwest::Client` pinned to the validated socket addresses.
pub async fn resolve_and_build_client(
    url: &Url,
    allow_local: bool,
    connect_timeout: Duration,
    request_timeout: Duration,
) -> Result<Client, SsrfError> {
    validate_url_syntax(url)?;

    let port = url.port_or_known_default().ok_or(SsrfError::MissingHost)?;
    let host = url.host().ok_or(SsrfError::MissingHost)?;

    let (domain_to_pin, socket_addrs): (Option<String>, Vec<SocketAddr>) = match host {
        Host::Ipv4(v4) => {
            let ip = IpAddr::V4(v4);
            validate_ip(ip, allow_local)?;
            (None, vec![SocketAddr::new(ip, port)])
        }
        Host::Ipv6(v6) => {
            let ip = IpAddr::V6(v6);
            validate_ip(ip, allow_local)?;
            (None, vec![SocketAddr::new(ip, port)])
        }
        Host::Domain(domain) => {
            let resolved: Vec<SocketAddr> = tokio::net::lookup_host((domain, port))
                .await
                .map_err(|e| SsrfError::DnsResolutionFailed {
                    host: domain.to_owned(),
                    reason: e.to_string(),
                })?
                .collect();

            if resolved.is_empty() {
                return Err(SsrfError::NoAddresses(domain.to_owned()));
            }
            for addr in &resolved {
                validate_ip(addr.ip(), allow_local)?;
            }
            (Some(domain.to_owned()), resolved)
        }
    };

    let mut builder = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(connect_timeout)
        .timeout(request_timeout);

    if let Some(domain) = domain_to_pin {
        builder = builder.resolve_to_addrs(&domain, &socket_addrs);
    }

    builder
        .build()
        .map_err(|e| SsrfError::ClientBuild(e.to_string()))
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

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
    fn allows_public_ips_and_blocks_non_http_schemes() {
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

        assert!(validate_url_syntax(&Url::parse("file:///etc/passwd").unwrap()).is_err());
        assert!(validate_url_syntax(&Url::parse("gopher://1.1.1.1:70/").unwrap()).is_err());
        assert!(validate_url_syntax(&Url::parse("ftp://example.com/file").unwrap()).is_err());
        assert!(
            validate_url_syntax(&Url::parse("http://user:pass@example.com/").unwrap()).is_err()
        );
        assert!(validate_url_syntax(&Url::parse("https://example.com/api").unwrap()).is_ok());
    }

    #[test]
    fn allow_local_permits_only_loopback_and_still_blocks_metadata_and_private() {
        assert!(validate_ip(IpAddr::from_str("127.0.0.1").unwrap(), true).is_ok());
        assert!(validate_ip(IpAddr::from_str("::1").unwrap(), true).is_ok());
        assert!(validate_ip(IpAddr::from_str("::ffff:127.0.0.1").unwrap(), true).is_ok());

        // Metadata and RFC1918 remain blocked even when allow_local=true
        assert!(validate_ip(IpAddr::from_str("169.254.169.254").unwrap(), true).is_err());
        assert!(validate_ip(IpAddr::from_str("10.0.0.1").unwrap(), true).is_err());
        assert!(validate_ip(IpAddr::from_str("172.16.0.1").unwrap(), true).is_err());
        assert!(validate_ip(IpAddr::from_str("192.168.1.1").unwrap(), true).is_err());
    }
}
