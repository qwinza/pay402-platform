import { describe, expect, it } from "vitest";
import {
  computeNonce,
  computeRequestHash,
  LocalFirewallError,
  LocalWalletFirewall,
  PROTOCOL_VERSION,
  ProtocolVerificationError,
  type PaymentChallenge,
} from "../src/index.js";

const SPLITTER = "0x1111111111111111111111111111111111111111" as const;
const PROVIDER = "0x2222222222222222222222222222222222222222" as const;
const USDC = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as const;
const NOW_MS = 1_900_000_000_000n;
const NOW_SECS = NOW_MS / 1000n;
const enc = new TextEncoder();

function makeChallenge(opts?: {
  method?: string;
  path?: string;
  body?: Uint8Array;
  mcpTool?: string;
  saltByte?: number;
  amount?: bigint;
  feeBps?: number;
  network?: string;
  asset?: `0x${string}`;
  validBefore?: bigint;
  overrideRequestHash?: `0x${string}`;
  overrideNonce?: `0x${string}`;
}): PaymentChallenge {
  const method = opts?.method ?? "POST";
  const path = opts?.path ?? "/p/demo";
  const body = opts?.body ?? enc.encode('{"q":"hi"}');
  const feeBps = opts?.feeBps ?? 150;
  const amount = opts?.amount ?? 1_000_000n;
  const saltByte = opts?.saltByte ?? 1;
  const reqHash = computeRequestHash(method, path, opts?.mcpTool, body);
  const salt = `0x${saltByte.toString(16).padStart(2, "0").repeat(32)}` as const;
  const nonce =
    feeBps <= 500
      ? computeNonce(84_532n, SPLITTER, PROVIDER, feeBps, reqHash, salt)
      : (`0x${"00".repeat(32)}` as const);
  return {
    protocolVersion: PROTOCOL_VERSION,
    requestId: "00000000-0000-0000-0000-000000000001",
    network: opts?.network ?? "base-sepolia",
    chainId: 84_532n,
    asset: opts?.asset ?? USDC,
    payTo: SPLITTER,
    provider: PROVIDER,
    amountMicroUsdc: amount,
    feeMicroUsdc: (amount * BigInt(feeBps)) / 10_000n,
    feeBps,
    requestHash: opts?.overrideRequestHash ?? reqHash,
    salt,
    nonce: opts?.overrideNonce ?? nonce,
    validBefore: opts?.validBefore ?? NOW_SECS + 60n,
    resource: path,
    eip712Name: "USD Coin",
    eip712Version: "2",
  };
}

function makeFirewall(overrides?: Partial<ConstructorParameters<typeof LocalWalletFirewall>[0]>) {
  return new LocalWalletFirewall({
    maxPerCallMicro: 1_000_000n,
    sessionBudgetMicro: 2_000_000n,
    allowedDomains: ["127.0.0.1", "gateway.pay402.dev"],
    allowedNetworks: ["base-sepolia"],
    allowedAssets: [USDC],
    localLoopThreshold10s: 2,
    nowMsFn: () => NOW_MS,
    ...overrides,
  });
}

describe("LocalWalletFirewall", () => {
  it("rejects non-bigint money and empty allowlists", () => {
    expect(() =>
      makeFirewall({ maxPerCallMicro: 100 as unknown as bigint }),
    ).toThrow(TypeError);
    expect(() =>
      makeFirewall({ sessionBudgetMicro: 1.5 as unknown as bigint }),
    ).toThrow(TypeError);
    expect(() =>
      makeFirewall({ allowedDomains: [], allowAnyDomain: false }),
    ).toThrow();
    expect(() =>
      makeFirewall({ allowedAssets: [], allowAnyAsset: false }),
    ).toThrow();
  });

  it("blocks allowlist violations and rogue gateway challenges", async () => {
    const fw = makeFirewall();
    const body = enc.encode('{"q":"hi"}');

    await expect(
      fw.verifyAndReserve({
        url: "https://evil.example/p/demo",
        method: "POST",
        body,
        challenge: makeChallenge(),
      }),
    ).rejects.toMatchObject({ reason: "DOMAIN_NOT_ALLOWED" });

    await expect(
      fw.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body,
        challenge: makeChallenge({ network: "ethereum-mainnet" }),
      }),
    ).rejects.toMatchObject({ reason: "NETWORK_NOT_ALLOWED" });

    await expect(
      fw.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body,
        challenge: makeChallenge({ asset: "0x9999999999999999999999999999999999999999" }),
      }),
    ).rejects.toMatchObject({ reason: "ASSET_NOT_ALLOWED" });

    await expect(
      fw.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body,
        challenge: makeChallenge({ feeBps: 501 }),
      }),
    ).rejects.toThrow(ProtocolVerificationError);

    await expect(
      fw.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body,
        challenge: makeChallenge({ validBefore: NOW_SECS + 121n }),
      }),
    ).rejects.toMatchObject({ reason: "INVALID_EXPIRY_WINDOW" });

    await expect(
      fw.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body,
        challenge: makeChallenge({ validBefore: NOW_SECS }),
      }),
    ).rejects.toMatchObject({ reason: "CHALLENGE_EXPIRED" });

    await expect(
      fw.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body,
        challenge: makeChallenge({ overrideRequestHash: `0x${"ff".repeat(32)}` }),
      }),
    ).rejects.toMatchObject({ reason: "REQUEST_HASH_MISMATCH" });

    await expect(
      fw.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body,
        challenge: makeChallenge({ overrideNonce: `0x${"ee".repeat(32)}` }),
      }),
    ).rejects.toMatchObject({ reason: "NONCE_MISMATCH" });
  });

  it("enforces per-call cap, concurrency mutex, loop breaker, and idempotent rollback", async () => {
    const fw = makeFirewall();
    await expect(
      fw.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body: enc.encode('{"q":"1"}'),
        challenge: makeChallenge({ body: enc.encode('{"q":"1"}'), amount: 1_000_001n }),
      }),
    ).rejects.toMatchObject({ reason: "MAX_PER_CALL_EXCEEDED" });

    const outcomes = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const body = enc.encode(`{"idx":${i}}`);
        try {
          await fw.verifyAndReserve({
            url: "http://127.0.0.1:8080/p/demo",
            method: "POST",
            body,
            challenge: makeChallenge({ body, saltByte: i + 1 }),
          });
          return true;
        } catch (err) {
          expect(err).toBeInstanceOf(LocalFirewallError);
          expect((err as LocalFirewallError).reason).toBe("SESSION_BUDGET_EXCEEDED");
          return false;
        }
      }),
    );

    expect(outcomes.filter(Boolean).length).toBe(2);
    expect(outcomes.filter((v) => !v).length).toBe(8);
    expect(fw.spentMicro).toBe(2_000_000n);
    expect(fw.remainingBudgetMicro).toBe(0n);

    const fwLoop = makeFirewall({
      maxPerCallMicro: 1_000_000n,
      sessionBudgetMicro: 5_000_000n,
      localLoopThreshold10s: 2,
    });
    const sameBody = enc.encode('{"same":true}');
    const r1 = await fwLoop.verifyAndReserve({
      url: "http://127.0.0.1:8080/p/demo",
      method: "POST",
      body: sameBody,
      challenge: makeChallenge({ body: sameBody, saltByte: 1 }),
    });
    await fwLoop.verifyAndReserve({
      url: "http://127.0.0.1:8080/p/demo",
      method: "POST",
      body: sameBody,
      challenge: makeChallenge({ body: sameBody, saltByte: 2 }),
    });
    await expect(
      fwLoop.verifyAndReserve({
        url: "http://127.0.0.1:8080/p/demo",
        method: "POST",
        body: sameBody,
        challenge: makeChallenge({ body: sameBody, saltByte: 3 }),
      }),
    ).rejects.toMatchObject({ reason: "LOCAL_LOOP_DETECTED" });

    expect(await fwLoop.rollback(r1.reservationId)).toBe(true);
    expect(fwLoop.spentMicro).toBe(1_000_000n);
    expect(await fwLoop.rollback(r1.reservationId)).toBe(false);
    expect(fwLoop.spentMicro).toBe(1_000_000n);
  });
});
