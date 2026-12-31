import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  assertMicroUsdc,
  computeNonce,
  computeRequestHash,
  decodeBase64JsonText,
  encodeBase64JsonString,
  encodeNoncePreimage,
  MAX_PAYMENT_HEADER_BYTES,
  normalizeRequestPath,
  parsePaymentChallengeHeader,
  PROTOCOL_VERSION,
  ProtocolError,
  signReceiveWithAuthorization,
  unixNowSecs,
  type PaymentChallenge,
} from "../src/index.js";

const CANONICAL_NONCE_VECTOR =
  "0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e";
const TEST_PK = "0x00000000000000000000000000000000000000000000000000000000000a11ce";
const SPLITTER = "0x1111111111111111111111111111111111111111" as const;
const PROVIDER = "0x2222222222222222222222222222222222222222" as const;
const USDC = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as const;
const SECP256K1_N_HALF =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n / 2n;

describe("crypto", () => {
  it("matches Phase 1 canonical computeNonce vector", () => {
    const reqHash = `0x${"00".repeat(31)}01`;
    const salt = `0x${"00".repeat(31)}02`;
    const preimage = encodeNoncePreimage(84_532n, SPLITTER, PROVIDER, 150, reqHash, salt);
    // 0x + 192 * 2 = 386
    expect(preimage.length).toBe(386);
    const nonce = computeNonce(84_532n, SPLITTER, PROVIDER, 150, reqHash, salt);
    expect(nonce).toBe(CANONICAL_NONCE_VECTOR);
  });

  it("normalizes path and detects single-byte body change", () => {
    expect(normalizeRequestPath("//p/demo/?a=1")).toBe("/p/demo?a=1");
    const enc = new TextEncoder();
    const h1 = computeRequestHash("post", "//p/demo/", undefined, enc.encode('{"payload":"original"}'));
    const h2 = computeRequestHash("POST", "/p/demo", undefined, enc.encode('{"payload":"original"}'));
    expect(h1).toBe(h2);

    const h3 = computeRequestHash("POST", "/p/demo", undefined, enc.encode('{"payload":"origina1"}'));
    expect(h1).not.toBe(h3);

    const mcp1 = computeRequestHash("POST", "/mcp/demo", "tool_a", enc.encode("{}"));
    const mcp2 = computeRequestHash("POST", "/mcp/demo", "tool_b", enc.encode("{}"));
    expect(mcp1).not.toBe(mcp2);
  });

  it("enforces strict bigint for micro-USDC", () => {
    expect(assertMicroUsdc(0n)).toBe(0n);
    expect(assertMicroUsdc(1_000_000n)).toBe(1_000_000n);
    expect(() => assertMicroUsdc(1000 as unknown as bigint)).toThrow(TypeError);
    expect(() => assertMicroUsdc(1.5 as unknown as bigint)).toThrow(TypeError);
    expect(() => assertMicroUsdc(true as unknown as bigint)).toThrow(TypeError);
    expect(() => assertMicroUsdc("1000" as unknown as bigint)).toThrow(TypeError);
    expect(() => assertMicroUsdc(-1n)).toThrow(RangeError);
  });

  it("rejects oversized payment headers and non-integer JSON money", () => {
    expect(() => decodeBase64JsonText("!".repeat(MAX_PAYMENT_HEADER_BYTES + 1))).toThrow(
      ProtocolError,
    );
    const badJson = encodeBase64JsonString(
      JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        requestId: "00000000-0000-0000-0000-000000000001",
        network: "base-sepolia",
        chainId: 84532,
        asset: USDC,
        payTo: SPLITTER,
        provider: PROVIDER,
        amountMicroUsdc: 100.5,
        feeMicroUsdc: 0,
        feeBps: 0,
        requestHash: `0x${"00".repeat(32)}`,
        salt: `0x${"00".repeat(32)}`,
        nonce: `0x${"00".repeat(32)}`,
        validBefore: 1900000000,
        resource: "/p/demo",
        eip712Name: "USD Coin",
        eip712Version: "2",
      }),
    );
    expect(() => parsePaymentChallengeHeader(badJson)).toThrow(ProtocolError);
  });

  it("signs EIP-3009 ReceiveWithAuthorization with canonical low-s and integer JSON fields", async () => {
    const now = unixNowSecs();
    const reqHash = computeRequestHash(
      "POST",
      "/p/demo",
      undefined,
      new TextEncoder().encode('{"hello":"world"}'),
    );
    const salt = `0x${"11".repeat(32)}` as const;
    const nonce = computeNonce(84_532n, SPLITTER, PROVIDER, 150, reqHash, salt);

    const challenge: PaymentChallenge = {
      protocolVersion: PROTOCOL_VERSION,
      requestId: "00000000-0000-0000-0000-000000000001",
      network: "base-sepolia",
      chainId: 84_532n,
      asset: USDC,
      payTo: SPLITTER,
      provider: PROVIDER,
      amountMicroUsdc: 1_000_000n,
      feeMicroUsdc: 15_000n,
      feeBps: 150,
      requestHash: reqHash,
      salt,
      nonce,
      validBefore: now + 60n,
      resource: "/p/demo",
      eip712Name: "USD Coin",
      eip712Version: "2",
    };

    const encoded = await signReceiveWithAuthorization(TEST_PK, challenge, now);
    const rawJson = decodeBase64JsonText(encoded);
    expect(rawJson).toContain('"value":1000000,');
    const parsed = JSON.parse(rawJson) as {
      protocolVersion: string;
      authorization: {
        from: string;
        to: string;
        value: number;
        validAfter: number;
        validBefore: number;
        nonce: string;
      };
      signature: string;
    };
    expect(parsed.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(parsed.authorization.from).toBe(privateKeyToAccount(TEST_PK).address.toLowerCase());
    expect(parsed.authorization.to).toBe(SPLITTER);
    expect(parsed.authorization.nonce).toBe(nonce);
    expect(parsed.authorization.validBefore - parsed.authorization.validAfter).toBeLessThanOrEqual(
      120,
    );

    const sigRaw = parsed.signature.slice(2);
    expect(sigRaw.length).toBe(130);
    const sVal = BigInt("0x" + sigRaw.slice(64, 128));
    const vVal = Number.parseInt(sigRaw.slice(128, 130), 16);
    expect(sVal > 0n && sVal <= SECP256K1_N_HALF).toBe(true);
    expect([27, 28]).toContain(vVal);
  });
});

