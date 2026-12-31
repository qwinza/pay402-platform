// TypeScript E2E driver for Phase 3 (invoked by tests/scripts/e2e-phase3.sh).
import assert from "node:assert/strict";
import {
  LocalFirewallError,
  LocalWalletFirewall,
  Pay402AgentClient,
} from "../../packages/sdk-ts/dist/index.js";

function env(name) {
  const val = (process.env[name] ?? "").trim();
  if (!val) throw new Error(`missing required env var: ${name}`);
  return val;
}

const scenario = process.argv[2];
const proxyUrl = env("E2E_PROXY_URL");
const usdc = env("USDC_CONTRACT_ADDRESS");
const payerPk = env("E2E_PAYER_PRIVATE_KEY");
const mainKey = env("E2E_MAIN_POLICY_KEY");

if (scenario === "s2") {
  const fw = new LocalWalletFirewall({
    maxPerCallMicro: 2_000_000n,
    sessionBudgetMicro: 10_000_000n,
    allowedDomains: ["127.0.0.1"],
    allowedNetworks: ["base-sepolia"],
    allowedAssets: [usdc],
    localLoopThreshold10s: 10,
  });
  const client = new Pay402AgentClient({
    privateKey: payerPk,
    policyKey: mainKey,
    firewall: fw,
  });

  const rest = await client.postJson(`${proxyUrl}/p/p3-rest-paid`, {
    sdk: "typescript",
    step: "rest",
  });
  assert.equal(rest.status, 200);
  assert.equal(rest.dailyRemainingMicro, 7_000_000n);
  assert.ok(rest.paymentResponse?.ledgerId);

  const mcp = await client.callMcpTool(
    `${proxyUrl}/mcp/p3-mcp-paid`,
    "weather_lookup",
    { city: "Surabaya", sdk: "typescript" },
  );
  assert.equal(mcp.status, 200);
  assert.equal(mcp.dailyRemainingMicro, 6_000_000n);
  assert.ok(mcp.paymentResponse?.ledgerId);
  assert.equal(fw.spentMicro, 2_000_000n);

  console.log(
    JSON.stringify({
      rest_ledger_id: rest.paymentResponse.ledgerId,
      mcp_ledger_id: mcp.paymentResponse.ledgerId,
    }),
  );
} else if (scenario === "s7") {
  let httpCalls = 0;
  let signCalls = 0;
  const countingFetch = async (input, init) => {
    httpCalls += 1;
    return globalThis.fetch(input, init);
  };
  const spySigner = async () => {
    signCalls += 1;
    throw new Error("signer MUST NOT run when local cap blocks");
  };
  const fw = new LocalWalletFirewall({
    maxPerCallMicro: 500_000n,
    sessionBudgetMicro: 1_000_000n,
    allowedDomains: ["127.0.0.1"],
    allowedNetworks: ["base-sepolia"],
    allowedAssets: [usdc],
  });
  const client = new Pay402AgentClient({
    privateKey: payerPk,
    policyKey: mainKey,
    firewall: fw,
    fetchImpl: countingFetch,
    signerFn: spySigner,
  });

  let blocked = false;
  try {
    await client.postJson(`${proxyUrl}/p/p3-rest-paid`, { local_block_ts: true });
  } catch (err) {
    assert.ok(err instanceof LocalFirewallError);
    assert.equal(err.reason, "MAX_PER_CALL_EXCEEDED");
    blocked = true;
  }
  assert.equal(blocked, true);
  assert.equal(httpCalls, 1);
  assert.equal(signCalls, 0);
  console.log(JSON.stringify({ reason: "MAX_PER_CALL_EXCEEDED", httpCalls, signCalls }));
} else {
  throw new Error(`unknown scenario '${scenario}'`);
}

