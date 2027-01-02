import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import util from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHAIN_ID_BASE_MAINNET,
  CHAIN_ID_BASE_SEPOLIA,
  computeNonce,
  computeRequestHash,
  createFirewallFetch,
  encodeBase64JsonString,
  HEADER_PAYMENT,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_X402_PAYMENT_REQUIRED,
  HEADER_X402_PAYMENT_RESPONSE,
  HEADER_X402_PAYMENT_SIGNATURE,
  JsonFileSpendStore,
  KILL_SWITCH_ENV_VAR,
  LocalFirewallError,
  LocalWalletFirewall,
  MAX_AUTH_WINDOW_SECS,
  MAX_PAYMENT_HEADER_BYTES,
  normalizeNetworkAndChainId,
  parseHttp402Challenge,
  Pay402AgentClient,
  Pay402FirewallClient,
  PROTOCOL_VERSION,
  ProtocolError,
  ProtocolVerificationError,
  USDC_BASE_MAINNET,
  USDC_BASE_SEPOLIA,
  type FirewallDecisionEvent,
} from "../src/index.js";

const TEST_PK = "0x00000000000000000000000000000000000000000000000000000000000a11ce";
const MERCHANT = "0x2222222222222222222222222222222222222222" as const;
const SPLITTER = "0x1111111111111111111111111111111111111111" as const;
const NOW_MS = 1_900_000_000_000n;
const NOW_SECS = NOW_MS / 1000n;
const NEXT_DAY_MS = NOW_MS + 86_400_000n;

function x402V2Header(opts?: {
  amount?: string;
  network?: string;
  asset?: string;
  scheme?: string;
  maxTimeoutSeconds?: number;
  extraAccepts?: Record<string, unknown>[];
}): string {
  const accepts: Record<string, unknown>[] = [...(opts?.extraAccepts ?? [])];
  accepts.push({
    scheme: opts?.scheme ?? "exact",
    network: opts?.network ?? "eip155:84532",
    amount: opts?.amount ?? "250000",
    asset: opts?.asset ?? USDC_BASE_SEPOLIA,
    payTo: MERCHANT,
    maxTimeoutSeconds: opts?.maxTimeoutSeconds ?? 60,
    extra: { name: "USDC", version: "2" },
  });
  return encodeBase64JsonString(JSON.stringify({ x402Version: 2, accepts }));
}

function pay402V1Header(url: string, method: string, amount = 200_000n): string {
  const parsed = new URL(url);
  const path = `${parsed.pathname}${parsed.search}`;
  const reqHash = computeRequestHash(method, path, undefined, new Uint8Array());
  const salt = `0x${"55".repeat(32)}` as const;
  const nonce = computeNonce(CHAIN_ID_BASE_SEPOLIA, SPLITTER, MERCHANT, 150, reqHash, salt);
  const fee = (amount * 150n) / 10_000n;
  const validBefore = NOW_SECS + 60n;
  return encodeBase64JsonString(
    `{"protocolVersion":"${PROTOCOL_VERSION}","requestId":"req-pay402-v1",` +
      `"network":"base-sepolia","chainId":84532,"asset":"${USDC_BASE_SEPOLIA}",` +
      `"payTo":"${SPLITTER}","provider":"${MERCHANT}",` +
      `"amountMicroUsdc":${amount.toString()},"feeMicroUsdc":${fee.toString()},"feeBps":150,` +
      `"requestHash":"${reqHash}","salt":"${salt}","nonce":"${nonce}",` +
      `"validBefore":${validBefore.toString()},"resource":"${path}",` +
      `"eip712Name":"USDC","eip712Version":"2"}`,
  );
}

const tempDirs: string[] = [];
afterEach(() => {
  delete process.env[KILL_SWITCH_ENV_VAR];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Facilitator-Agnostic Standalone Firewall (PRD-08)", () => {
  it("normalizes networks and parses x402 v2 multi-accept with timeout cap", () => {
    expect(normalizeNetworkAndChainId("base")).toEqual({
      network: "base",
      chainId: CHAIN_ID_BASE_MAINNET,
    });
    expect(normalizeNetworkAndChainId("eip155:8453")).toEqual({
      network: "base",
      chainId: CHAIN_ID_BASE_MAINNET,
    });
    expect(normalizeNetworkAndChainId("base-sepolia")).toEqual({
      network: "base-sepolia",
      chainId: CHAIN_ID_BASE_SEPOLIA,
    });
    expect(normalizeNetworkAndChainId("eip155:84532")).toEqual({
      network: "base-sepolia",
      chainId: CHAIN_ID_BASE_SEPOLIA,
    });
    expect(normalizeNetworkAndChainId("eip155:10")).toEqual({
      network: "eip155:10",
      chainId: 10n,
    });
    expect(() => normalizeNetworkAndChainId("solana:mainnet")).toThrow(ProtocolError);

    const parsed = parseHttp402Challenge({
      headers: new Headers({
        [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({
          amount: "100000",
          network: "eip155:8453",
          asset: USDC_BASE_MAINNET,
          maxTimeoutSeconds: 600,
          extraAccepts: [
            {
              scheme: "exact",
              network: "eip155:10",
              amount: "999999",
              asset: "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
              payTo: MERCHANT,
            },
          ],
        }),
      }),
      url: "https://api.example.com/data",
      nowSecs: NOW_SECS,
      allowedChainIds: new Set([CHAIN_ID_BASE_MAINNET]),
      allowedAssets: new Set([USDC_BASE_MAINNET]),
    });

    expect(parsed.challengeFormat).toBe("x402");
    expect(parsed.chainId).toBe(CHAIN_ID_BASE_MAINNET);
    expect(parsed.asset).toBe(USDC_BASE_MAINNET);
    expect(parsed.paymentHeaderName).toBe(HEADER_X402_PAYMENT_SIGNATURE);
    expect(parsed.validBefore).toBe(NOW_SECS + MAX_AUTH_WINDOW_SECS);

    // Non-exact scheme rejected
    expect(() =>
      parseHttp402Challenge({
        headers: new Headers({ [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({ scheme: "upto" }) }),
        nowSecs: NOW_SECS,
      }),
    ).toThrow(ProtocolVerificationError);

    // Invalid amounts rejected
    for (const badAmount of [1.25, "-100", "1e5", true]) {
      const hdr = encodeBase64JsonString(
        JSON.stringify({
          x402Version: 2,
          accepts: [
            {
              scheme: "exact",
              network: "eip155:84532",
              amount: badAmount,
              asset: USDC_BASE_SEPOLIA,
              payTo: MERCHANT,
            },
          ],
        }),
      );
      expect(() =>
        parseHttp402Challenge({
          headers: new Headers({ [HEADER_X402_PAYMENT_REQUIRED]: hdr }),
          nowSecs: NOW_SECS,
        }),
      ).toThrow(ProtocolError);
    }

    // Oversized body rejected
    expect(() =>
      parseHttp402Challenge({
        headers: new Headers(),
        body: new TextEncoder().encode("{" + " ".repeat(MAX_PAYMENT_HEADER_BYTES) + "}"),
        nowSecs: NOW_SECS,
      }),
    ).toThrow(ProtocolError);
  });

  it("handles x402 v2 header, x402 v1 body, Pay402 v1 header, and wrapFetch middleware", async () => {
    const events: FirewallDecisionEvent[] = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const pathname = new URL(url).pathname;
      const headers = new Headers(init?.headers);

      if (pathname === "/v2") {
        const sig = headers.get(HEADER_X402_PAYMENT_SIGNATURE);
        if (!sig) {
          return new Response("", {
            status: 402,
            headers: { [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({ amount: "250000" }) },
          });
        }
        const proof = JSON.parse(Buffer.from(sig, "base64").toString("utf8")) as {
          x402Version: number;
          payload: { authorization: { value: string } };
        };
        expect(proof.x402Version).toBe(2);
        expect(proof.payload.authorization.value).toBe("250000");
        const receipt = encodeBase64JsonString(
          JSON.stringify({ success: true, network: "eip155:84532", transaction: "0xabc123" }),
        );
        return new Response(JSON.stringify({ source: "x402-v2" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            [HEADER_X402_PAYMENT_RESPONSE]: receipt,
          },
        });
      }

      if (pathname === "/v1-body") {
        const sig = headers.get(HEADER_PAYMENT);
        if (!sig) {
          return new Response(
            JSON.stringify({
              x402Version: 1,
              accepts: [
                {
                  scheme: "exact",
                  network: "base-sepolia",
                  maxAmountRequired: "150000",
                  asset: USDC_BASE_SEPOLIA,
                  payTo: MERCHANT,
                  maxTimeoutSeconds: 60,
                },
              ],
            }),
            { status: 402, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ source: "x402-v1" }), { status: 200 });
      }

      if (!headers.get(HEADER_PAYMENT)) {
        return new Response("", {
          status: 402,
          headers: {
            [HEADER_PAYMENT_REQUIRED]: pay402V1Header(url, init?.method ?? "GET", 200_000n),
          },
        });
      }
      const payResp = encodeBase64JsonString(
        JSON.stringify({
          requestId: "req-pay402-v1",
          ledgerId: "ledger-1",
          status: "queued",
          txHash: null,
          network: "base-sepolia",
          payer: "0x0000000000000000000000000000000000000001",
          amountMicroUsdc: 200000,
          feeMicroUsdc: 3000,
        }),
      );
      return new Response(JSON.stringify({ source: "pay402-v1" }), {
        status: 200,
        headers: { [HEADER_PAYMENT_RESPONSE]: payResp },
      });
    };

    const client = new Pay402FirewallClient({
      privateKey: TEST_PK,
      maxPerCallMicroUsdc: 500_000n,
      dailyLimitMicroUsdc: 2_000_000n,
      allowedDomains: ["api.example.com"],
      onDecision: (e) => events.push(e),
      nowMsFn: () => NOW_MS,
      fetchImpl: mockFetch,
    });

    const rV2 = await client.get("https://api.example.com/v2");
    expect(rV2.status).toBe(200);
    expect(rV2.paymentResponse?.status).toBe("settled");
    expect(rV2.paymentResponse?.txHash).toBe("0xabc123");

    const rV1 = await client.get("https://api.example.com/v1-body");
    expect(rV1.status).toBe(200);
    expect(rV1.json()).toEqual({ source: "x402-v1" });

    const wrappedFetch = client.wrapFetch();
    const rP402 = await wrappedFetch("https://api.example.com/pay402");
    expect(rP402.status).toBe(200);
    expect(await rP402.json()).toEqual({ source: "pay402-v1" });

    expect(client.firewall.dailySpentMicro).toBe(600_000n);
    expect(client.firewall.dailyRemainingMicro).toBe(1_400_000n);
    expect(events.map((e) => e.decision)).toEqual(["ALLOW", "ALLOW", "ALLOW"]);
    expect(events.map((e) => e.amountMicroUsdc)).toEqual([250_000n, 150_000n, 200_000n]);

    for (const e of events) {
      const txt = util.inspect(e);
      expect(txt).not.toContain(TEST_PK);
      expect(txt).not.toContain(TEST_PK.slice(2));
    }
    expect(util.inspect(client)).not.toContain(TEST_PK.slice(2));

    // Also verify createFirewallFetch convenience helper
    const dropInFetch = createFirewallFetch({
      privateKey: TEST_PK,
      maxPerCallMicroUsdc: 500_000n,
      dailyLimitMicroUsdc: 1_000_000n,
      allowedDomains: ["api.example.com"],
      nowMsFn: () => NOW_MS,
      fetchImpl: mockFetch,
    });
    const res = await dropInFetch("https://api.example.com/v2");
    expect(res.status).toBe(200);
  });

  it("blocks x402 downgrade in gateway mode", async () => {
    const fwGw = new LocalWalletFirewall({
      mode: "gateway",
      maxPerCallMicro: 500_000n,
      sessionBudgetMicro: 1_000_000n,
      allowedDomains: ["api.example.com"],
      allowedNetworks: ["base-sepolia"],
      allowedAssets: [USDC_BASE_SEPOLIA],
      nowMsFn: () => NOW_MS,
    });
    const ch = parseHttp402Challenge({
      headers: new Headers({ [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({ amount: "100000" }) }),
      url: "https://api.example.com/v2",
      nowSecs: NOW_SECS,
    });
    await expect(
      fwGw.verifyAndReserve({
        url: "https://api.example.com/v2",
        method: "GET",
        body: new Uint8Array(),
        challenge: ch,
      }),
    ).rejects.toMatchObject({ reason: "UNSUPPORTED_PROTOCOL_VERSION" });

    const client = new Pay402AgentClient({
      privateKey: TEST_PK,
      firewall: fwGw,
      fetchImpl: async () =>
        new Response("", {
          status: 402,
          headers: { [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header() },
        }),
    });
    await expect(client.get("https://api.example.com/v2")).rejects.toThrow(ProtocolError);
  });

  it("enforces domain allowlist, SSRF IP guards, scheme checks, and cross-chain USDC guard", async () => {
    const fwStrict = new LocalWalletFirewall({
      mode: "agnostic",
      maxPerCallMicroUsdc: 500_000n,
      dailyLimitMicroUsdc: 1_000_000n,
      allowAnyDomain: true,
      allowInsecureLocalhost: false,
      nowMsFn: () => NOW_MS,
    });

    for (const ssrfUrl of [
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/internal",
      "https://192.168.1.5/admin",
      "https://[::ffff:169.254.169.254]/meta",
      "http://127.0.0.1:8080/local",
      "https://localhost/local",
    ]) {
      expect(() => fwStrict.verifyDomain(ssrfUrl)).toThrow(
        expect.objectContaining({ reason: "SSRF_BLOCKED" }),
      );
    }

    for (const insecure of ["http://api.example.com/paid", "file:///etc/passwd"]) {
      expect(() => fwStrict.verifyDomain(insecure)).toThrow(
        expect.objectContaining({ reason: "INSECURE_SCHEME" }),
      );
    }
    expect(() => fwStrict.verifyDomain("https://api.example.com/paid")).not.toThrow();

    const fwLocal = new LocalWalletFirewall({
      mode: "agnostic",
      maxPerCallMicroUsdc: 500_000n,
      dailyLimitMicroUsdc: 1_000_000n,
      allowedDomains: ["127.0.0.1", "api.example.com"],
      allowInsecureLocalhost: true,
      nowMsFn: () => NOW_MS,
    });
    expect(() => fwLocal.verifyDomain("http://127.0.0.1:9000/cheap")).not.toThrow();
    expect(() => fwLocal.verifyDomain("http://api.example.com/paid")).toThrow(
      expect.objectContaining({ reason: "INSECURE_SCHEME" }),
    );

    const badUsdc = parseHttp402Challenge({
      headers: new Headers({
        [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({
          network: "eip155:8453",
          asset: USDC_BASE_SEPOLIA,
        }),
      }),
      nowSecs: NOW_SECS,
    });
    await expect(
      fwStrict.verifyAndReserve({
        url: "https://api.example.com/paid",
        method: "GET",
        body: new Uint8Array(),
        challenge: badUsdc,
      }),
    ).rejects.toMatchObject({ reason: "ASSET_NOT_ALLOWED" });

    const opChallenge = parseHttp402Challenge({
      headers: new Headers({
        [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({
          network: "eip155:10",
          asset: USDC_BASE_MAINNET,
        }),
      }),
      nowSecs: NOW_SECS,
    });
    await expect(
      fwStrict.verifyAndReserve({
        url: "https://api.example.com/paid",
        method: "GET",
        body: new Uint8Array(),
        challenge: opChallenge,
      }),
    ).rejects.toMatchObject({ reason: "CHAIN_NOT_ALLOWED" });
  });

  it("persists daily cap across restarts, rolls over UTC days, rolls back, and fails closed on corrupt JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pay402-sdk-ts-"));
    tempDirs.push(dir);
    const stateFile = join(dir, "spend-state.json");
    let currentMs = NOW_MS;

    const fw1 = new LocalWalletFirewall({
      mode: "agnostic",
      maxPerCallMicroUsdc: 400_000n,
      dailyLimitMicroUsdc: 700_000n,
      allowedDomains: ["api.example.com"],
      stateFile,
      nowMsFn: () => currentMs,
    });
    const ch = parseHttp402Challenge({
      headers: new Headers({ [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({ amount: "400000" }) }),
      nowSecs: NOW_SECS,
    });

    const r1 = await fw1.verifyAndReserve({
      url: "https://api.example.com/a",
      method: "GET",
      body: new Uint8Array(),
      challenge: ch,
    });
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as {
      dailySpentMicroUsdc: Record<string, string>;
    };
    expect(raw.dailySpentMicroUsdc["2030-03-17"]).toBe("400000");

    // Simulated restart
    const fw2 = new LocalWalletFirewall({
      mode: "agnostic",
      maxPerCallMicroUsdc: 400_000n,
      dailyLimitMicroUsdc: 700_000n,
      allowedDomains: ["api.example.com"],
      stateFile,
      nowMsFn: () => currentMs,
    });
    expect(fw2.dailySpentMicro).toBe(400_000n);
    expect(fw2.dailyRemainingMicro).toBe(300_000n);
    await expect(
      fw2.verifyAndReserve({
        url: "https://api.example.com/b",
        method: "GET",
        body: new Uint8Array(),
        challenge: ch,
      }),
    ).rejects.toMatchObject({ reason: "DAILY_LIMIT_EXCEEDED" });

    // Rollback persists
    expect(await fw1.rollback(r1.reservationId)).toBe(true);
    expect(fw1.dailySpentMicro).toBe(0n);

    // UTC rollover resets
    await fw1.verifyAndReserve({
      url: "https://api.example.com/c",
      method: "GET",
      body: new Uint8Array(),
      challenge: ch,
    });
    expect(fw1.dailySpentMicro).toBe(400_000n);
    currentMs = NEXT_DAY_MS;
    expect(fw1.dailySpentMicro).toBe(0n);
    expect(fw1.dailyRemainingMicro).toBe(700_000n);

    const corruptFile = join(dir, "corrupt.json");
    writeFileSync(corruptFile, "{bad json", "utf8");
    expect(() => new JsonFileSpendStore(corruptFile)).toThrow(
      expect.objectContaining({ reason: "STATE_STORE_CORRUPT" }),
    );

    const badValFile = join(dir, "bad-val.json");
    writeFileSync(
      badValFile,
      JSON.stringify({ version: 1, dailySpentMicroUsdc: { "2030-03-17": "12.34" } }),
      "utf8",
    );
    expect(() => new JsonFileSpendStore(badValFile)).toThrow(
      expect.objectContaining({ reason: "STATE_STORE_CORRUPT" }),
    );
  });

  it("enforces local kill-switch (freeze + env var) and loop breaker before signing", async () => {
    const events: FirewallDecisionEvent[] = [];
    let signCalls = 0;

    const client = new Pay402FirewallClient({
      privateKey: TEST_PK,
      maxPerCallMicroUsdc: 500_000n,
      dailyLimitMicroUsdc: 2_000_000n,
      allowedDomains: ["api.example.com"],
      localLoopThreshold10s: 2,
      onDecision: (e) => events.push(e),
      nowMsFn: () => NOW_MS,
      fetchImpl: async () =>
        new Response("", {
          status: 402,
          headers: { [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({ amount: "100000" }) },
        }),
      signerFn: async () => {
        signCalls += 1;
        return encodeBase64JsonString("{}");
      },
    });

    client.freeze("incident");
    expect(client.isFrozen).toBe(true);
    await expect(client.get("https://api.example.com/loop")).rejects.toMatchObject({
      reason: "KILL_SWITCH_ACTIVE",
    });
    expect(signCalls).toBe(0);

    client.unfreeze();
    expect(client.isFrozen).toBe(false);

    process.env[KILL_SWITCH_ENV_VAR] = "1";
    expect(client.isFrozen).toBe(true);
    await expect(client.get("https://api.example.com/loop")).rejects.toMatchObject({
      reason: "KILL_SWITCH_ACTIVE",
    });
    expect(signCalls).toBe(0);
    delete process.env[KILL_SWITCH_ENV_VAR];

    // Loop breaker
    const fwLoop = new LocalWalletFirewall({
      mode: "agnostic",
      maxPerCallMicroUsdc: 500_000n,
      dailyLimitMicroUsdc: 2_000_000n,
      allowedDomains: ["api.example.com"],
      localLoopThreshold10s: 2,
      onDecision: (e) => events.push(e),
      nowMsFn: () => NOW_MS,
    });
    const ch = parseHttp402Challenge({
      headers: new Headers({ [HEADER_X402_PAYMENT_REQUIRED]: x402V2Header({ amount: "100000" }) }),
      nowSecs: NOW_SECS,
    });
    await fwLoop.verifyAndReserve({
      url: "https://api.example.com/same",
      method: "GET",
      body: new Uint8Array(),
      challenge: ch,
    });
    await fwLoop.verifyAndReserve({
      url: "https://api.example.com/same",
      method: "GET",
      body: new Uint8Array(),
      challenge: ch,
    });
    await expect(
      fwLoop.verifyAndReserve({
        url: "https://api.example.com/same",
        method: "GET",
        body: new Uint8Array(),
        challenge: ch,
      }),
    ).rejects.toBeInstanceOf(LocalFirewallError);
    expect(events[events.length - 1]?.decision).toBe("BLOCKED");
    expect(events[events.length - 1]?.reason).toBe("LOCAL_LOOP_DETECTED");
  });
});

