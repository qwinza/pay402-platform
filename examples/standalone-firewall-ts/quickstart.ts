/**
 * Pay402 Standalone Firewall — 5-Minute Zero-Infra TypeScript Quickstart.
 *
 * Run directly on Node 24+ (zero extra install, no proxy or Redis required):
 *   node examples/standalone-firewall-ts/quickstart.ts
 *
 * In an external app, import from "@pay402-agent/sdk".
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  HEADER_X402_PAYMENT_REQUIRED,
  HEADER_X402_PAYMENT_RESPONSE,
  HEADER_X402_PAYMENT_SIGNATURE,
  LocalFirewallError,
  Pay402FirewallClient,
  USDC_BASE_SEPOLIA,
} from "../../packages/sdk-ts/dist/index.js";

// Public Anvil/Hardhat dummy test key — NEVER use real funds!
const DEMO_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const MERCHANT_ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

function startMockX402Server(): Promise<{ server: http.Server; baseUrl: string }> {
  const prices = new Map<string, string>([
    ["/cheap", "100000"],     // $0.10 USDC
    ["/expensive", "2000000"], // $2.00 USDC
  ]);
  const server = http.createServer((req, res) => {
    const amount = prices.get(req.url ?? "/cheap") ?? "100000";
    if (!req.headers[HEADER_X402_PAYMENT_SIGNATURE.toLowerCase()]) {
      const challenge = {
        x402Version: 2,
        accepts: [{
          scheme: "exact",
          network: "eip155:84532",
          amount,
          asset: USDC_BASE_SEPOLIA,
          payTo: MERCHANT_ADDRESS,
          maxTimeoutSeconds: 60,
          extra: { name: "USDC", version: "2" },
        }],
      };
      const b64 = Buffer.from(JSON.stringify(challenge), "utf8").toString("base64");
      res.writeHead(402, {
        "content-type": "application/json",
        [HEADER_X402_PAYMENT_REQUIRED]: b64,
      });
      res.end(JSON.stringify(challenge));
      return;
    }
    const receipt = Buffer.from(
      JSON.stringify({ success: true, network: "eip155:84532", transaction: "0xmock" }),
      "utf8",
    ).toString("base64");
    res.writeHead(200, {
      "content-type": "application/json",
      [HEADER_X402_PAYMENT_RESPONSE]: receipt,
    });
    res.end(JSON.stringify({ ok: true, paidMicroUsdc: amount }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function runQuickstart(baseUrl: string): Promise<void> {
  // --- Core Firewall Usage (< 25 lines) ---
  const client = new Pay402FirewallClient({
    privateKey: DEMO_PRIVATE_KEY,
    maxPerCallMicroUsdc: 500_000n,  // $0.50 max per request
    dailyLimitMicroUsdc: 2_000_000n, // $2.00 daily cap
    allowedDomains: ["127.0.0.1"],
    allowInsecureLocalhost: true,    // dev-only for local mock server
    onDecision: (e) =>
      console.log(`[audit] ${e.decision.padEnd(7)} ${e.reason.padEnd(21)} ${e.amountMicroUsdc.toString().padStart(8)} uUSDC  ${e.url}`),
  });

  const ok = await client.get(`${baseUrl}/cheap`);       // $0.10 -> ALLOW & 200 OK
  console.log(`1) /cheap     -> HTTP ${ok.status} ${ok.text()}`);

  try {
    await client.get(`${baseUrl}/expensive`);            // $2.00 -> BLOCKED pre-sign
  } catch (err) {
    if (err instanceof LocalFirewallError) console.log(`2) /expensive -> BLOCKED (${err.reason})`);
    else throw err;
  }

  client.freeze("incident response");                    // Local Kill-Switch ON
  try {
    await client.get(`${baseUrl}/cheap`);                // $0.10 -> BLOCKED pre-sign
  } catch (err) {
    if (err instanceof LocalFirewallError) console.log(`3) /cheap     -> BLOCKED (${err.reason})`);
    else throw err;
  }
  // --- End Core Firewall Usage ---
}

const { server, baseUrl } = await startMockX402Server();
try {
  await runQuickstart(baseUrl);
} finally {
  server.close();
}

