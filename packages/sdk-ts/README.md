# @pay402-agent/sdk

TypeScript SDK for the [Pay402 Gateway & Agent Wallet Firewall](https://github.com/qwinza/pay402-platform). Enables autonomous AI agents to pay per request over HTTP `402 Payment Required` (REST and MCP JSON-RPC 2.0) using EIP-3009 (`receiveWithAuthorization`) signatures in Base USDC, guarded by a pre-signing `LocalWalletFirewall`.

## Highlights

- **Zero floating-point money:** All monetary values use integer `bigint` denominated in micro-USDC (`1 USDC = 1_000_000n`).
- **Pre-signing `LocalWalletFirewall`:** Enforces domain, network, and asset allowlists, per-call and session budgets, and loop detection strictly before accessing the private key.
- **Automatic HTTP 402 negotiation:** Supports REST (`get`, `postJson`, `request`) and MCP `tools/call` (`callMcpTool`) with automatic rollback on unbilled or `5xx` responses.
- **Secret redaction:** `privateKey` and `policyKey` are stored in private class fields and omitted from `toJSON()`, `toString()`, and `util.inspect()`.

## Installation

Requires Node.js >= 20.0.0.

```bash
npm install @pay402-agent/sdk
```

## Quickstart

```ts
import {
  GatewayBlockedError,
  LocalFirewallError,
  LocalWalletFirewall,
  Pay402AgentClient,
} from "@pay402-agent/sdk";

const firewall = new LocalWalletFirewall({
  maxPerCallMicro: 100_000n,      // $0.10 USDC
  sessionBudgetMicro: 1_000_000n, // $1.00 USDC
  allowedDomains: ["pay402.example.com"],
  allowedNetworks: ["base-sepolia"],
  allowedAssets: ["0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
});

const client = new Pay402AgentClient({
  privateKey: process.env.AGENT_PRIVATE_KEY!,
  firewall,
  policyKey: process.env.AGENT_POLICY_KEY,
});

try {
  // Paid REST request
  const resp = await client.get("https://pay402.example.com/v1/weather");
  console.log(resp.status, resp.json(), resp.dailyRemainingMicro);

  // Paid MCP JSON-RPC 2.0 tools/call
  const mcp = await client.callMcpTool(
    "https://pay402.example.com/mcp",
    "search_docs",
    { query: "eip-3009" },
  );
  console.log(mcp.status, mcp.result);
} catch (err) {
  if (err instanceof LocalFirewallError) {
    console.error(`Blocked locally (${err.reason}): ${err.message}`);
  } else if (err instanceof GatewayBlockedError) {
    console.error(`Blocked by gateway (${err.statusCode} ${err.errorCode}): ${err.message}`);
  } else {
    throw err;
  }
}
```

## Error Classes

- `LocalFirewallError`: Rejected locally before signing (domain, budget, loop, or policy mismatch).
- `GatewayBlockedError`: Gateway returned `403`, `409`, or `429` with structured error metadata.
- `ProtocolVerificationError`: Challenge integrity verification failed before signing.
- `ProtocolError`: Malformed HTTP 402 protocol header or missing `X-PAYMENT-REQUIRED`.

## Links

- Repository: https://github.com/qwinza/pay402-platform
- Issues: https://github.com/qwinza/pay402-platform/issues
- Releases: https://github.com/qwinza/pay402-platform/releases

## License

MIT
