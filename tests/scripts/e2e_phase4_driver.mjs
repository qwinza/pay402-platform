// E2E Phase 4 driver: tests all 7 PRD-04 scenarios against live Dashboard + Proxy + Settler + Anvil + Redis + Postgres.
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  GatewayBlockedError,
  LocalWalletFirewall,
  Pay402AgentClient,
} from "../../packages/sdk-ts/dist/index.js";

function env(name) {
  const val = (process.env[name] ?? "").trim();
  if (!val) throw new Error(`missing required env var: ${name}`);
  return val;
}

const dashboardUrl = env("E2E_DASHBOARD_URL");
const proxyUrl = env("E2E_PROXY_URL");
const mockUrl = env("E2E_MOCK_URL");
const usdcAddr = env("USDC_CONTRACT_ADDRESS");
const payerPk = env("E2E_PAYER_PRIVATE_KEY");
const payerAddr = env("E2E_PAYER_ADDR");
const providerAddr = env("E2E_PROVIDER_ADDR");
const providerAltAddr = env("E2E_PROVIDER_ALT_ADDR");
const keyCaptureFile = env("E2E_KEY_CAPTURE_FILE");

function extractSessionCookie(res) {
  const setCookies = res.headers.getSetCookie();
  assert.ok(setCookies.length > 0, "expected Set-Cookie header");
  const sessionCookie = setCookies.find((c) => c.startsWith("pay402_session="));
  assert.ok(sessionCookie, "expected pay402_session cookie");
  assert.match(sessionCookie, /HttpOnly/i, "session cookie must be HttpOnly");
  assert.match(sessionCookie, /SameSite=Lax/i, "session cookie must be SameSite=Lax");
  return sessionCookie.split(";")[0];
}

async function apiFetch(path, { method = "GET", cookie, body, origin = dashboardUrl, extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (cookie) headers.Cookie = cookie;
  if (origin !== null && method !== "GET") headers.Origin = origin;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${dashboardUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, res };
}

function makeAgentClient(policyKey) {
  const fw = new LocalWalletFirewall({
    maxPerCallMicro: 2_000_000n,
    sessionBudgetMicro: 10_000_000n,
    allowedDomains: ["127.0.0.1"],
    allowedNetworks: ["base-sepolia"],
    allowedAssets: [usdcAddr],
    localLoopThreshold10s: 20,
  });
  return new Pay402AgentClient({
    privateKey: payerPk,
    policyKey,
    firewall: fw,
  });
}

async function waitLedgerSettled(cookie, ledgerId) {
  for (let i = 0; i < 80; i += 1) {
    const r = await apiFetch("/api/ledger?status=settled", { cookie });
    assert.equal(r.status, 200);
    const match = r.json.entries.find((e) => e.id === ledgerId);
    if (match && match.latest_status === "settled" && /^0x[0-9a-fA-F]{64}$/.test(match.tx_hash ?? "")) {
      return match;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ledger ${ledgerId} to settle in /api/ledger`);
}

// =====================================================================
// Scenario 1: Auth & Re-Auth Payout Wallet
// =====================================================================
const tenantAPassword = "TenantA-StrongPassword-2026!";
const tenantBPassword = "TenantB-StrongPassword-2026!";

const regA = await apiFetch("/api/auth/register", {
  method: "POST",
  body: {
    email: "p4-tenant-a@pay402.local",
    password: tenantAPassword,
    payout_wallet: providerAltAddr,
  },
});
assert.equal(regA.status, 201, `register A failed: ${JSON.stringify(regA.json)}`);
assert.equal(regA.json.account.password_hash, undefined);
extractSessionCookie(regA.res);

const loginA = await apiFetch("/api/auth/login", {
  method: "POST",
  body: { email: "p4-tenant-a@pay402.local", password: tenantAPassword },
});
assert.equal(loginA.status, 200);
const cookieA = extractSessionCookie(loginA.res);

const regB = await apiFetch("/api/auth/register", {
  method: "POST",
  body: { email: "p4-tenant-b@pay402.local", password: tenantBPassword },
});
assert.equal(regB.status, 201);
const cookieB = extractSessionCookie(regB.res);

const badWalletUpdate = await apiFetch("/api/account/payout-wallet", {
  method: "PATCH",
  cookie: cookieA,
  body: { payout_wallet: providerAddr, current_password: "WrongPassword!" },
});
assert.equal(badWalletUpdate.status, 401);

const okWalletUpdate = await apiFetch("/api/account/payout-wallet", {
  method: "PATCH",
  cookie: cookieA,
  body: { payout_wallet: providerAddr, current_password: tenantAPassword },
});
assert.equal(okWalletUpdate.status, 200);
assert.equal(okWalletUpdate.json.account.payout_wallet, providerAddr);
console.log("[PASS] Scenario 1 (Auth + HttpOnly cookie + Re-Auth payout_wallet)");

// =====================================================================
// Scenario 2: Provider Route + Agent Policy One-Time Key Reveal
// =====================================================================
const routeRes = await apiFetch("/api/routes", {
  method: "POST",
  cookie: cookieA,
  body: {
    slug: "p4-mcp-weather",
    protocol: "mcp",
    upstream_url: `${mockUrl}/mcp`,
    mcp_tool_name: "weather_lookup",
    price_usd: "1.00",
    platform_fee_bps: 150,
  },
});
assert.equal(routeRes.status, 201, `create route failed: ${JSON.stringify(routeRes.json)}`);
const routeId = routeRes.json.route.id;
assert.equal(routeRes.json.route.price_micro_usdc, "1000000");
assert.equal(routeRes.json.route.gateway_url, `${proxyUrl}/mcp/p4-mcp-weather`);

const policyRes = await apiFetch("/api/policies", {
  method: "POST",
  cookie: cookieA,
  body: {
    name: "p4-agent-alpha",
    agent_wallet: payerAddr,
    max_per_call_usd: "2.00",
    daily_limit_usd: "5.00",
    max_rpm: 30,
    loop_threshold_10s: 10,
    allowed_route_slugs: ["p4-mcp-weather"],
  },
});
assert.equal(policyRes.status, 201, `create policy failed: ${JSON.stringify(policyRes.json)}`);
const policyId = policyRes.json.policy.id;
const policyKey1 = policyRes.json.policy_api_key;
assert.match(policyKey1, /^agp_live_[0-9a-f]{64}$/);
fs.appendFileSync(keyCaptureFile, `${policyKey1}\n`);

// Ensure GET /api/policies NEVER exposes raw key or policy_api_key_hash
const listPolicies = await apiFetch("/api/policies", { cookie: cookieA });
assert.equal(listPolicies.status, 200);
const listPoliciesStr = JSON.stringify(listPolicies.json);
assert.ok(!listPoliciesStr.includes(policyKey1), "raw policy key leaked in GET /api/policies");
assert.ok(!listPoliciesStr.includes("policy_api_key_hash"), "hash field leaked in GET /api/policies");
console.log("[PASS] Scenario 2 (MCP route + policy one-time key reveal, zero leak on GET)");

// =====================================================================
// Scenario 3: Cross-Tenant Anti-IDOR Isolation
// =====================================================================
assert.equal((await apiFetch(`/api/routes/${routeId}`, { cookie: cookieB })).status, 404);
assert.equal(
  (await apiFetch(`/api/routes/${routeId}`, { method: "PATCH", cookie: cookieB, body: { is_active: false } })).status,
  404,
);
assert.equal((await apiFetch(`/api/policies/${policyId}`, { cookie: cookieB })).status, 404);
assert.equal(
  (await apiFetch(`/api/policies/${policyId}`, { method: "PATCH", cookie: cookieB, body: { name: "hacked" } })).status,
  404,
);
assert.equal(
  (await apiFetch(`/api/policies/${policyId}/freeze`, { method: "POST", cookie: cookieB, body: { frozen: true } })).status,
  404,
);
assert.equal(
  (await apiFetch(`/api/policies/${policyId}/rotate-key`, { method: "POST", cookie: cookieB })).status,
  404,
);
const tenantBLedger = await apiFetch("/api/ledger", { cookie: cookieB });
assert.equal(tenantBLedger.status, 200);
assert.equal(tenantBLedger.json.entries.length, 0);
const tenantBRoutes = await apiFetch("/api/routes", { cookie: cookieB });
assert.equal(tenantBRoutes.json.routes.length, 0);
console.log("[PASS] Scenario 3 (Cross-tenant Anti-IDOR 404 & empty lists)");

// =====================================================================
// Scenario 4: Live MCP Payment -> Anvil Settlement -> Ledger & Redis Live Spend
// =====================================================================
const client1 = makeAgentClient(policyKey1);
const pay1 = await client1.callMcpTool(
  `${proxyUrl}/mcp/p4-mcp-weather`,
  "weather_lookup",
  { city: "Jakarta", run: 1 },
);
assert.equal(pay1.status, 200);
assert.equal(pay1.dailyRemainingMicro, 4_000_000n);
const settledRow = await waitLedgerSettled(cookieA, pay1.paymentResponse.ledgerId);
assert.equal(settledRow.amount_micro_usdc, "1000000");

const liveAfter1 = await apiFetch("/api/policies", { cookie: cookieA });
const policyAfter1 = liveAfter1.json.policies.find((p) => p.id === policyId);
assert.equal(policyAfter1.daily_spent_micro, "1000000");
assert.equal(policyAfter1.daily_remaining_micro, "4000000");

const overviewA = await apiFetch("/api/overview", { cookie: cookieA });
assert.equal(overviewA.status, 200);
assert.equal(overviewA.json.kpis.gross_volume_micro, "1000000");
assert.equal(overviewA.json.kpis.platform_fee_micro, "15000");
assert.equal(overviewA.json.kpis.provider_revenue_micro, "985000");

const tenantBAuditAfter = await apiFetch("/api/audit", { cookie: cookieB });
assert.ok(!JSON.stringify(tenantBAuditAfter.json).includes(policyId), "Tenant A audit leaked to Tenant B");
console.log(`[PASS] Scenario 4 (Live payment settled tx=${settledRow.tx_hash}, live Redis spent=1000000)`);

// =====================================================================
// Scenario 5: Instant Kill-Switch End-to-End (Freeze -> 403 -> Unfreeze -> 200)
// =====================================================================
const freezeRes = await apiFetch(`/api/policies/${policyId}/freeze`, {
  method: "POST",
  cookie: cookieA,
  body: { frozen: true },
});
assert.equal(freezeRes.status, 200);
assert.equal(freezeRes.json.policy.is_frozen, true);
assert.equal(freezeRes.json.policy.redis_frozen, true);
assert.equal(freezeRes.json.redis_synced, true);

let blockedByKillSwitch = false;
try {
  await client1.callMcpTool(`${proxyUrl}/mcp/p4-mcp-weather`, "weather_lookup", { city: "Bandung", run: 2 });
} catch (err) {
  assert.ok(err instanceof GatewayBlockedError, `expected GatewayBlockedError, got ${err}`);
  assert.equal(err.statusCode, 403);
  assert.equal(err.errorCode, "FIREWALL_POLICY_BLOCKED");
  assert.equal(err.reason, "KILL_SWITCH_ACTIVE");
  blockedByKillSwitch = true;
}
assert.equal(blockedByKillSwitch, true);

const unfreezeRes = await apiFetch(`/api/policies/${policyId}/freeze`, {
  method: "POST",
  cookie: cookieA,
  body: { frozen: false },
});
assert.equal(unfreezeRes.status, 200);
assert.equal(unfreezeRes.json.policy.effective_frozen, false);
assert.equal(unfreezeRes.json.policy.redis_frozen, false);

const pay2 = await client1.callMcpTool(
  `${proxyUrl}/mcp/p4-mcp-weather`,
  "weather_lookup",
  { city: "Bandung", run: 3 },
);
assert.equal(pay2.status, 200);
await waitLedgerSettled(cookieA, pay2.paymentResponse.ledgerId);
console.log("[PASS] Scenario 5 (Instant Kill-Switch: freeze -> 403 KILL_SWITCH_ACTIVE -> unfreeze -> 200 OK)");

// =====================================================================
// Scenario 6: Policy Key Rotation (old key -> 403, new key -> 200)
// =====================================================================
const rotateRes = await apiFetch(`/api/policies/${policyId}/rotate-key`, {
  method: "POST",
  cookie: cookieA,
});
assert.equal(rotateRes.status, 200);
const policyKey2 = rotateRes.json.policy_api_key;
assert.match(policyKey2, /^agp_live_[0-9a-f]{64}$/);
assert.notEqual(policyKey2, policyKey1);
fs.appendFileSync(keyCaptureFile, `${policyKey2}\n`);

let oldKeyRejected = false;
try {
  await client1.callMcpTool(`${proxyUrl}/mcp/p4-mcp-weather`, "weather_lookup", { city: "Medan", run: 4 });
} catch (err) {
  assert.ok(err instanceof GatewayBlockedError);
  assert.equal(err.statusCode, 403);
  assert.equal(err.reason, "INVALID_POLICY_KEY");
  oldKeyRejected = true;
}
assert.equal(oldKeyRejected, true);

const client2 = makeAgentClient(policyKey2);
const pay3 = await client2.callMcpTool(
  `${proxyUrl}/mcp/p4-mcp-weather`,
  "weather_lookup",
  { city: "Medan", run: 5 },
);
assert.equal(pay3.status, 200);
await waitLedgerSettled(cookieA, pay3.paymentResponse.ledgerId);
console.log("[PASS] Scenario 6 (Key rotation: old key 403 INVALID_POLICY_KEY, new key 200 OK)");

// =====================================================================
// Scenario 7: CSRF Origin Rejection, Login Rate Limit 429 & Zero-Leak Audit
// =====================================================================
const csrfRes = await apiFetch(`/api/policies/${policyId}/freeze`, {
  method: "POST",
  cookie: cookieA,
  origin: "https://evil.attacker.example",
  body: { frozen: true },
});
assert.equal(csrfRes.status, 403);
assert.equal(csrfRes.json.errorCode, "CSRF_ORIGIN_MISMATCH");

// Rate limit test: 5/min per (ip, email)
let saw429 = false;
for (let i = 0; i < 8; i += 1) {
  const attempt = await apiFetch("/api/auth/login", {
    method: "POST",
    body: { email: "p4-ratelimit@pay402.local", password: "wrong-password-123" },
  });
  if (attempt.status === 429) {
    saw429 = true;
    break;
  }
  assert.equal(attempt.status, 401);
}
assert.equal(saw429, true, "expected 429 RATE_LIMITED on repeated failed logins");

const auditA = await apiFetch("/api/audit?limit=100", { cookie: cookieA });
assert.equal(auditA.status, 200);
const auditStr = JSON.stringify(auditA.json);
assert.ok(!auditStr.includes(policyKey1), "old key leaked in /api/audit");
assert.ok(!auditStr.includes(policyKey2), "new key leaked in /api/audit");
assert.ok(!auditStr.includes("scrypt$"), "password hash leaked in /api/audit");
assert.ok(!auditStr.includes(tenantAPassword), "password leaked in /api/audit");
console.log("[PASS] Scenario 7 (CSRF 403 + Login Rate Limit 429 + Audit zero-leak)");
