import { describe, expect, it } from "vitest";
import {
  buildSessionCookieOptions,
  extractSessionTokenFromRequest,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  SESSION_COOKIE_NAME,
  verifyPassword,
} from "@/lib/auth";

describe("auth.ts scrypt and session utilities", () => {
  it("hashes and verifies passwords with scrypt and random salt", async () => {
    const h1 = await hashPassword("correct horse battery staple");
    const h2 = await hashPassword("correct horse battery staple");

    expect(h1).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(h1).not.toBe(h2);

    expect(await verifyPassword("correct horse battery staple", h1)).toBe(true);
    expect(await verifyPassword("wrong password value", h1)).toBe(false);
    expect(await verifyPassword("correct horse battery staple", null)).toBe(false);
    expect(await verifyPassword("correct horse battery staple", "malformed")).toBe(false);
  });

  it("generates 32-byte hex session tokens and hashes with SHA-256", () => {
    const t1 = generateSessionToken();
    const t2 = generateSessionToken();
    expect(t1).toMatch(/^[0-9a-f]{64}$/);
    expect(t1).not.toBe(t2);

    const h1 = hashSessionToken(t1);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toBe(t1);
    expect(hashSessionToken("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });

  it("extracts valid session cookie tokens only", () => {
    const token = "a".repeat(64);
    const req = new Request("http://127.0.0.1:3000/api/auth/me", {
      headers: { Cookie: `foo=bar; ${SESSION_COOKIE_NAME}=${token}` },
    });
    expect(extractSessionTokenFromRequest(req)).toBe(token);

    const bad = new Request("http://127.0.0.1:3000/api/auth/me", {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=not-a-valid-hex-token` },
    });
    expect(extractSessionTokenFromRequest(bad)).toBeNull();
  });

  it("builds HttpOnly SameSite=Lax cookie options", () => {
    const opts = buildSessionCookieOptions(3600);
    expect(opts.httpOnly).toBe(true);
    expect(opts.sameSite).toBe("lax");
    expect(opts.path).toBe("/");
    expect(opts.maxAge).toBe(3600);
  });
});

