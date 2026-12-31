import { describe, expect, it } from "vitest";
import { verifyCsrfOrigin } from "@/lib/csrf";
import { generatePolicyApiKey, hashPolicyApiKey, POLICY_KEY_PREFIX } from "@/lib/policy-keys";
import { dailyRedisKey, frozenRedisKey, utcDateKey } from "@/lib/redis";

describe("csrf.ts origin protection", () => {
  it("allows safe GET/HEAD/OPTIONS requests unconditionally", () => {
    const req = new Request("http://127.0.0.1:3000/api/routes", {
      method: "GET",
      headers: { Host: "127.0.0.1:3000", Origin: "https://evil.example" },
    });
    expect(verifyCsrfOrigin(req)).toEqual({ ok: true });
  });

  it("allows matching same-origin mutations and rejects cross-origin", () => {
    const sameOrigin = new Request("http://127.0.0.1:3000/api/routes", {
      method: "POST",
      headers: { Host: "127.0.0.1:3000", Origin: "http://127.0.0.1:3000" },
    });
    expect(verifyCsrfOrigin(sameOrigin)).toEqual({ ok: true });

    const crossOrigin = new Request("http://127.0.0.1:3000/api/routes", {
      method: "POST",
      headers: { Host: "127.0.0.1:3000", Origin: "https://attacker.evil" },
    });
    expect(verifyCsrfOrigin(crossOrigin).ok).toBe(false);

    const nullOrigin = new Request("http://127.0.0.1:3000/api/routes", {
      method: "POST",
      headers: { Host: "127.0.0.1:3000", Origin: "null" },
    });
    expect(verifyCsrfOrigin(nullOrigin).ok).toBe(false);
  });

  it("checks Sec-Fetch-Site, Referer fallback, and form submissions without Origin", () => {
    const crossSiteFetch = new Request("http://127.0.0.1:3000/api/policies/1/freeze", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:3000",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(verifyCsrfOrigin(crossSiteFetch).ok).toBe(false);

    const badReferer = new Request("http://127.0.0.1:3000/api/policies/1/freeze", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:3000",
        Referer: "https://evil.example/page",
      },
    });
    expect(verifyCsrfOrigin(badReferer).ok).toBe(false);

    const formNoOrigin = new Request("http://127.0.0.1:3000/api/auth/login", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:3000",
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    expect(verifyCsrfOrigin(formNoOrigin).ok).toBe(false);

    const jsonNoOrigin = new Request("http://127.0.0.1:3000/api/routes", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:3000",
        "Content-Type": "application/json",
      },
    });
    expect(verifyCsrfOrigin(jsonNoOrigin).ok).toBe(false);
  });
});

describe("policy-keys.ts and Redis key compatibility with services/proxy", () => {
  it("generates agp_live_ keys and hashes matching Rust SHA-256 vector", () => {
    const { rawKey, keyHash } = generatePolicyApiKey();
    expect(rawKey.startsWith(POLICY_KEY_PREFIX)).toBe(true);
    expect(rawKey).toMatch(/^agp_live_[0-9a-f]{64}$/);
    expect(keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPolicyApiKey(rawKey)).toBe(keyHash);
    expect(hashPolicyApiKey("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });

  it("formats Redis keys matching services/proxy/src/firewall.rs", () => {
    const id = "11111111-1111-1111-1111-111111111111";
    const fixedDate = new Date("2026-12-31T23:59:59.000Z");
    expect(utcDateKey(fixedDate)).toBe("2026-12-31");
    expect(frozenRedisKey(id)).toBe(`fw:frozen:${id}`);
    expect(dailyRedisKey(id, utcDateKey(fixedDate))).toBe(`fw:daily:${id}:2026-12-31`);
  });
});

