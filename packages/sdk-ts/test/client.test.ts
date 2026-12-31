import util from "node:util";
import { describe, expect, it } from "vitest";
import {
  computeNonce,
  computeRequestHash,
  encodeBase64JsonString,
  GatewayBlockedError,
  HEADER_AGENT_POLICY_KEY,
  HEADER_FIREWALL_DAILY_REMAINING,
  HEADER_PAYMENT,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  LocalFirewallError,
  LocalWalletFirewall,
  Pay402AgentClient,
  PROTOCOL_VERSION,
  ProtocolVerificationError,
  unixNowSecs,
} from "../src/index.js";

const TEST_PK = "0x00000000000000000000000000000000000000000000000000000000000a11ce";
const POLICY_KEY = "pk_ts_super_secret_never_leak";
const SPLITTER = "0x1111111111111111111111111111111111111111" as const;
const PROVIDER = "0x2222222222222222222222222222222222222222" as const;
const USDC = "0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9" as const;

function buildChallengeHeader(
  url: string,
  method: string,
  bodyBytes: Uint8Array,
  opts?: { mcpTool?: string; amount?: bigint; tamperNonce?: boolean },
): string {
  const parsedUrl = new URL(url);
  const path = `${parsedUrl.pathname}${parsedUrl.search}`;
  const reqHash = computeRequestHash(method, path, opts?.mcpTool, bodyBytes);
  const salt = `0x${"42".repeat(32)}` as const;
  const amount = opts?.amount ?? 1_000_000n;
  const nonce = opts?.tamperNonce
    ? (`0x${"de".repeat(32)}` as const)
    : computeNonce(84_532n, SPLITTER, PROVIDER, 150, reqHash, salt);
  const fee = (amount * 150n) / 10_000n;
  const validBefore = unixNowSecs() + 60n;

  return encodeBase64JsonString(
    `{"protocolVersion":"${PROTOCOL_VERSION}",` +
      `"requestId":"00000000-0000-0000-0000-000000000010",` +
      `"network":"base-sepolia","chainId":84532,` +
      `"asset":"${USDC}","payTo":"${SPLITTER}","provider":"${PROVIDER}",` +
      `"amountMicroUsdc":${amount.toString()},"feeMicroUsdc":${fee.toString()},"feeBps":150,` +
      `"requestHash":"${reqHash}","salt":"${salt}","nonce":"${nonce}",` +
      `"validBefore":${validBefore.toString()},"resource":"${path}",` +
      `"eip712Name":"USD Coin","eip712Version":"2"}`,
  );
}

function makeFirewall(maxPerCall = 1_000_000n, budget = 5_000_000n) {
  return new LocalWalletFirewall({
    maxPerCallMicro: maxPerCall,
    sessionBudgetMicro: budget,
    allowedDomains: ["127.0.0.1"],
    allowedNetworks: ["base-sepolia"],
    allowedAssets: [USDC],
    localLoopThreshold10s: 5,
  });
}

describe("Pay402AgentClient", () => {
  it("redacts privateKey and policyKey in inspect, toString, and JSON.stringify", () => {
    const client = new Pay402AgentClient({
      privateKey: TEST_PK,
      policyKey: POLICY_KEY,
      firewall: makeFirewall(),
    });
    const texts = [util.inspect(client), client.toString(), JSON.stringify(client)];
    for (const t of texts) {
      expect(t).not.toContain(TEST_PK);
      expect(t).not.toContain(TEST_PK.slice(2));
      expect(t).not.toContain(POLICY_KEY);
      expect(t).toContain(client.walletAddress);
    }
  });

  it("handles REST 402 flow and MCP callMcpTool", async () => {
    let calls = 0;
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      calls += 1;
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      expect(headers.get(HEADER_AGENT_POLICY_KEY)).toBe(POLICY_KEY);
      const bodyBytes =
        init?.body instanceof Uint8Array
          ? init.body
          : typeof init?.body === "string"
            ? new TextEncoder().encode(init.body)
            : new Uint8Array();
      const isMcp = url.includes("/mcp/");

      if (!headers.has(HEADER_PAYMENT)) {
        return new Response(JSON.stringify({ errorCode: "PAYMENT_REQUIRED" }), {
          status: 402,
          headers: {
            "content-type": "application/json",
            [HEADER_PAYMENT_REQUIRED]: buildChallengeHeader(url, init?.method ?? "POST", bodyBytes, {
              mcpTool: isMcp ? "weather_lookup" : undefined,
            }),
          },
        });
      }

      const payResp = encodeBase64JsonString(
        JSON.stringify({
          requestId: "00000000-0000-0000-0000-000000000010",
          ledgerId: "00000000-0000-0000-0000-000000000099",
          status: "queued",
          txHash: null,
          network: "base-sepolia",
          payer: "0x0000000000000000000000000000000000000001",
          amountMicroUsdc: 1000000,
          feeMicroUsdc: 15000,
        }),
      );

      if (isMcp) {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { temp: "28C" } }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              [HEADER_PAYMENT_RESPONSE]: payResp,
              [HEADER_FIREWALL_DAILY_REMAINING]: "3000000",
            },
          },
        );
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          [HEADER_PAYMENT_RESPONSE]: payResp,
          [HEADER_FIREWALL_DAILY_REMAINING]: "4000000",
        },
      });
    };

    const fw = makeFirewall();
    const client = new Pay402AgentClient({
      privateKey: TEST_PK,
      policyKey: POLICY_KEY,
      firewall: fw,
      fetchImpl: mockFetch,
    });

    const rest = await client.postJson("http://127.0.0.1:8080/p/demo", { q: "rest" });
    expect(rest.status).toBe(200);
    expect(rest.dailyRemainingMicro).toBe(4_000_000n);
    expect(rest.paymentResponse?.status).toBe("queued");

    const mcp = await client.callMcpTool<{ temp: string }>(
      "http://127.0.0.1:8080/mcp/weather",
      "weather_lookup",
      { city: "Jakarta" },
    );
    expect(mcp.status).toBe(200);
    expect(mcp.result.temp).toBe("28C");
    expect(mcp.dailyRemainingMicro).toBe(3_000_000n);
    expect(fw.spentMicro).toBe(2_000_000n);
    expect(calls).toBe(4);
  });

  it("aborts rogue gateway and local cap before calling signer", async () => {
    let signCalls = 0;
    const spySigner = async () => {
      signCalls += 1;
      throw new Error("signer must not be called");
    };

    const rogueFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const bodyBytes =
        init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      return new Response("", {
        status: 402,
        headers: {
          [HEADER_PAYMENT_REQUIRED]: buildChallengeHeader(url, init?.method ?? "POST", bodyBytes, {
            tamperNonce: true,
          }),
        },
      });
    };

    const rogueClient = new Pay402AgentClient({
      privateKey: TEST_PK,
      firewall: makeFirewall(),
      fetchImpl: rogueFetch,
      signerFn: spySigner,
    });
    await expect(
      rogueClient.postJson("http://127.0.0.1:8080/p/demo", { q: "x" }),
    ).rejects.toThrow(ProtocolVerificationError);
    expect(signCalls).toBe(0);

    let reqCount = 0;
    const capFetch: typeof globalThis.fetch = async (input, init) => {
      reqCount += 1;
      const url = typeof input === "string" ? input : input.toString();
      const bodyBytes =
        init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      return new Response("", {
        status: 402,
        headers: {
          [HEADER_PAYMENT_REQUIRED]: buildChallengeHeader(url, init?.method ?? "POST", bodyBytes, {
            amount: 1_000_000n,
          }),
        },
      });
    };

    const capClient = new Pay402AgentClient({
      privateKey: TEST_PK,
      firewall: makeFirewall(500_000n, 2_000_000n),
      fetchImpl: capFetch,
      signerFn: spySigner,
    });
    await expect(
      capClient.postJson("http://127.0.0.1:8080/p/demo", { q: "x" }),
    ).rejects.toBeInstanceOf(LocalFirewallError);
    expect(signCalls).toBe(0);
    expect(reqCount).toBe(1);
  });

  it("rolls back local budget on 502, 504, and gateway 429 block", async () => {
    for (const status of [502, 504]) {
      const fw = makeFirewall();
      const failFetch: typeof globalThis.fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        const url = typeof input === "string" ? input : input.toString();
        const bodyBytes =
          init?.body instanceof Uint8Array ? init.body : new Uint8Array();
        if (!headers.has(HEADER_PAYMENT)) {
          return new Response("", {
            status: 402,
            headers: {
              [HEADER_PAYMENT_REQUIRED]: buildChallengeHeader(url, init?.method ?? "POST", bodyBytes),
            },
          });
        }
        return new Response(JSON.stringify({ errorCode: "UPSTREAM_BAD_RESPONSE" }), { status });
      };
      const client = new Pay402AgentClient({
        privateKey: TEST_PK,
        firewall: fw,
        fetchImpl: failFetch,
      });
      const resp = await client.postJson("http://127.0.0.1:8080/p/fail", { q: "x" });
      expect(resp.status).toBe(status);
      expect(fw.spentMicro).toBe(0n);
    }

    const fw = makeFirewall();
    const blockFetch: typeof globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const url = typeof input === "string" ? input : input.toString();
      const bodyBytes =
        init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      if (!headers.has(HEADER_PAYMENT)) {
        return new Response("", {
          status: 402,
          headers: {
            [HEADER_PAYMENT_REQUIRED]: buildChallengeHeader(url, init?.method ?? "POST", bodyBytes),
          },
        });
      }
      return new Response(
        JSON.stringify({
          errorCode: "FIREWALL_LOOP_DETECTED",
          reason: "LOOP_DETECTED",
          message: "loop",
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    };
    const client = new Pay402AgentClient({
      privateKey: TEST_PK,
      firewall: fw,
      fetchImpl: blockFetch,
    });
    await expect(
      client.postJson("http://127.0.0.1:8080/p/loop", { q: "x" }),
    ).rejects.toBeInstanceOf(GatewayBlockedError);
    expect(fw.spentMicro).toBe(0n);
  });
});

