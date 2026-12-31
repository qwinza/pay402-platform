import { describe, expect, it } from "vitest";
import {
  validateEvmAddress,
  validateFeeBps,
  validatePolicyCreateInput,
  validateRouteCreateInput,
  validateUpstreamUrl,
} from "@/lib/validation";

describe("validation.ts security and schema checks", () => {
  it("validates EVM addresses and rejects zero address", () => {
    expect(
      validateEvmAddress("0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65").ok,
    ).toBe(true);
    expect(
      validateEvmAddress("0x0000000000000000000000000000000000000000").ok,
    ).toBe(false);
    expect(validateEvmAddress("0x1234").ok).toBe(false);
    expect(validateEvmAddress("not-an-address").ok).toBe(false);
  });

  it("enforces platform_fee_bps bounds (0..500)", () => {
    expect(validateFeeBps(0).ok).toBe(true);
    expect(validateFeeBps(150).ok).toBe(true);
    expect(validateFeeBps(500).ok).toBe(true);
    expect(validateFeeBps(501).ok).toBe(false);
    expect(validateFeeBps(-1).ok).toBe(false);
    expect(validateFeeBps(1.5).ok).toBe(false);
  });

  it("blocks SSRF upstream URLs including IPv4 private, metadata, IPv6, and mapped forms", () => {
    const blockedUrls = [
      "http://127.0.0.1:8080/api",
      "http://localhost:8080/api",
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://10.0.0.1/internal",
      "http://172.16.0.5/internal",
      "http://192.168.1.1/router",
      "http://100.64.0.1/cgnat",
      "http://0.0.0.0/zero",
      "http://[::1]:8080/api",
      "http://[::ffff:127.0.0.1]/api",
      "http://[::ffff:169.254.169.254]/meta",
      "http://[::ffff:10.0.0.1]/priv",
      "http://[64:ff9b::169.254.169.254]/meta",
      "http://[fc00::1]/ula",
      "http://[fe80::1]/link",
      "http://2130706433/admin",
      "http://0x7f000001/admin",
      "http://0177.0.0.1/admin",
      "http://127.1/admin",
      "http://127.0.0.1./admin",
      "http://169.254.169.254./latest/meta-data/",
      "http://localhost./api",
      "http://metadata.google.internal./computeMetadata/v1/",
      "file:///etc/passwd",
      "gopher://127.0.0.1:6379",
      "http://user:pass@example.com/api",
    ];
    for (const bad of blockedUrls) {
      expect(validateUpstreamUrl(bad, false).ok, `expected SSRF block for ${bad}`).toBe(false);
    }

    expect(validateUpstreamUrl("https://api.example.com/v1/data", false).ok).toBe(true);

    // allowLocal permits ONLY canonical loopback while still blocking metadata, RFC1918, and obfuscated IPv4
    expect(validateUpstreamUrl("http://127.0.0.1:19092/mcp", true).ok).toBe(true);
    expect(validateUpstreamUrl("http://2130706433/admin", true).ok).toBe(false);
    expect(validateUpstreamUrl("http://0x7f000001/admin", true).ok).toBe(false);
    expect(validateUpstreamUrl("http://0177.0.0.1/admin", true).ok).toBe(false);
    expect(validateUpstreamUrl("http://127.1/admin", true).ok).toBe(false);
    expect(validateUpstreamUrl("http://169.254.169.254/latest/meta-data/", true).ok).toBe(false);
    expect(validateUpstreamUrl("http://169.254.169.254./latest/meta-data/", true).ok).toBe(false);
    expect(validateUpstreamUrl("http://metadata.google.internal./", true).ok).toBe(false);
    expect(validateUpstreamUrl("http://10.0.0.1/internal", true).ok).toBe(false);
    expect(validateUpstreamUrl("http://192.168.1.1/router", true).ok).toBe(false);
  });

  it("validates route and policy creation rules", () => {
    const validRoute = validateRouteCreateInput(
      {
        slug: "weather-mcp",
        protocol: "mcp",
        upstream_url: "https://api.example.com/mcp",
        mcp_tool_name: "weather_lookup",
        price_usd: "0.005",
        platform_fee_bps: 150,
      },
      false,
      "base-sepolia",
    );
    expect(validRoute.ok).toBe(true);
    if (validRoute.ok) {
      expect(validRoute.value.price_micro_usdc).toBe(5_000n);
    }

    const badLimit = validatePolicyCreateInput({
      name: "bad-policy",
      agent_wallet: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      max_per_call_usd: "5.00",
      daily_limit_usd: "2.00",
      max_rpm: 10,
      loop_threshold_10s: 3,
    });
    expect(badLimit.ok).toBe(false);

    const goodPolicy = validatePolicyCreateInput({
      name: "good-policy",
      agent_wallet: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      max_per_call_usd: "1.00",
      daily_limit_usd: "10.00",
      max_rpm: 30,
      loop_threshold_10s: 5,
      allowed_route_slugs: ["weather-mcp"],
    });
    expect(goodPolicy.ok).toBe(true);
  });
});

