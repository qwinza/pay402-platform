import http from "k6/http";
import exec from "k6/execution";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const DIRECT_BASE = __ENV.DIRECT_UPSTREAM_URL || "http://127.0.0.1:19096";
const PROXY_BASE = __ENV.PROXY_URL || "http://127.0.0.1:18086";
const SUMMARY_OUT = __ENV.SUMMARY_OUT || "/work/last-run-summary.json";
const SPIKE_POLICY_KEY = __ENV.LOAD_SPIKE_POLICY_KEY || "agp_live_load_spike_0001";
const PAID_POLICY_KEY = __ENV.LOAD_PAID_POLICY_KEY || "agp_live_load_paid_0002";

const preparedBundle = JSON.parse(open(__ENV.PREPARED_PAYMENTS_FILE || "/work/prepared-payments.json"));
const preparedPaid = preparedBundle.paid || [];
const preparedSpike = preparedBundle.spike || [];

const directMcpDuration = new Trend("direct_mcp_duration", true);
const proxiedMcpDuration = new Trend("proxied_mcp_duration", true);
const challenge402Duration = new Trend("challenge_402_duration", true);
const verifiedPaidDuration = new Trend("verified_paid_duration", true);
const spikeDuration = new Trend("spike_duration", true);

const directMcpCount = new Counter("direct_mcp_count");
const proxiedMcpCount = new Counter("proxied_mcp_count");
const challenge402Count = new Counter("challenge_402_count");
const verifiedPaidCount = new Counter("verified_paid_count");
const spikeCount = new Counter("spike_count");

const unexpected5xx = new Counter("unexpected_5xx");
const spike429Count = new Counter("spike_429_count");
const recoveryOkRate = new Rate("recovery_ok_rate");

const mcpListPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const jsonHeaders = { headers: { "Content-Type": "application/json" } };

export const options = {
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
  scenarios: {
    // Profile 1a: Direct upstream baseline MCP tools/list
    direct_mcp_baseline: {
      executor: "constant-vus",
      exec: "directMcp",
      vus: 20,
      duration: "10s",
      startTime: "0s",
    },
    // Profile 1b: Proxied free MCP tools/list
    proxied_mcp_free: {
      executor: "constant-vus",
      exec: "proxiedMcp",
      vus: 20,
      duration: "10s",
      startTime: "11s",
    },
    // Profile 2a: Paid 402 challenge throughput & latency
    paid_402_challenge: {
      executor: "constant-vus",
      exec: "challenge402",
      vus: 20,
      duration: "10s",
      startTime: "22s",
    },
    // Profile 2b: Verified paid EIP-3009 + Redis Lua flow
    paid_verified_flow: {
      executor: "shared-iterations",
      exec: "verifiedPaid",
      vus: 10,
      iterations: Math.min(preparedPaid.length, 40),
      maxDuration: "15s",
      startTime: "33s",
    },
    // Profile 3a: Spike triggering real 429 loop circuit breaker
    spike_circuit_breaker: {
      executor: "constant-vus",
      exec: "spikeBreaker",
      vus: 30,
      duration: "6s",
      startTime: "40s",
    },
    // Profile 3b: Post-spike recovery check after cooldown
    post_spike_recovery: {
      executor: "per-vu-iterations",
      exec: "recoveryCheck",
      vus: 5,
      iterations: 4,
      startTime: "51s",
    },
  },
  thresholds: {
    unexpected_5xx: ["count==0"],
    challenge_402_duration: ["p(95)<=25"],
    spike_429_count: ["count>=10"],
    recovery_ok_rate: ["rate==1"],
  },
};

export function directMcp() {
  const res = http.post(`${DIRECT_BASE}/mcp`, mcpListPayload, jsonHeaders);
  directMcpDuration.add(res.timings.duration);
  directMcpCount.add(1);
  if (res.status >= 500) unexpected5xx.add(1);
  check(res, { "direct mcp 200": (r) => r.status === 200 });
}

export function proxiedMcp() {
  const res = http.post(`${PROXY_BASE}/mcp/load-mcp-free`, mcpListPayload, jsonHeaders);
  proxiedMcpDuration.add(res.timings.duration);
  proxiedMcpCount.add(1);
  if (res.status >= 500) unexpected5xx.add(1);
  check(res, { "proxied mcp 200": (r) => r.status === 200 });
}

export function challenge402() {
  const res = http.post(`${PROXY_BASE}/p/load-rest-paid`, JSON.stringify({ load: true }), jsonHeaders);
  challenge402Duration.add(res.timings.duration);
  challenge402Count.add(1);
  if (res.status >= 500) unexpected5xx.add(1);
  check(res, {
    "challenge 402": (r) => r.status === 402,
    "has X-PAYMENT-REQUIRED": (r) => Boolean(r.headers["X-Payment-Required"] || r.headers["X-PAYMENT-REQUIRED"]),
  });
}

export function verifiedPaid() {
  const idx = exec.scenario.iterationInTest;
  if (idx >= preparedPaid.length) return;
  const item = preparedPaid[idx];
  const res = http.post(`${PROXY_BASE}/p/load-rest-paid`, item.body, {
    headers: {
      "Content-Type": "application/json",
      "X-AGENT-POLICY-KEY": PAID_POLICY_KEY,
      "X-PAYMENT": item.x_payment,
    },
  });
  verifiedPaidDuration.add(res.timings.duration);
  verifiedPaidCount.add(1);
  if (res.status >= 500) unexpected5xx.add(1);
  check(res, { "verified paid 200": (r) => r.status === 200 });
}

export function spikeBreaker() {
  const idx = exec.scenario.iterationInTest;
  if (idx < preparedSpike.length) {
    const item = preparedSpike[idx];
    const res = http.post(`${PROXY_BASE}/p/load-rest-spike`, item.body, {
      headers: {
        "Content-Type": "application/json",
        "X-AGENT-POLICY-KEY": SPIKE_POLICY_KEY,
        "X-PAYMENT": item.x_payment,
      },
    });
    spikeDuration.add(res.timings.duration);
    spikeCount.add(1);
    if (res.status === 429) spike429Count.add(1);
    if (res.status >= 500) unexpected5xx.add(1);
    check(res, { "spike signed no 5xx": (r) => r.status < 500 });
    return;
  }

  const res = http.post(`${PROXY_BASE}/p/load-rest-spike`, JSON.stringify({ spike: __VU }), {
    headers: {
      "Content-Type": "application/json",
      "X-AGENT-POLICY-KEY": SPIKE_POLICY_KEY,
    },
  });
  spikeDuration.add(res.timings.duration);
  spikeCount.add(1);
  if (res.status === 429) spike429Count.add(1);
  if (res.status >= 500) unexpected5xx.add(1);
  check(res, { "spike no 5xx": (r) => r.status < 500 });
  sleep(0.02);
}

export function recoveryCheck() {
  const r1 = http.post(`${PROXY_BASE}/mcp/load-mcp-free`, mcpListPayload, jsonHeaders);
  const r2 = http.post(`${PROXY_BASE}/p/load-rest-paid`, JSON.stringify({ recover: true }), jsonHeaders);
  if (r1.status >= 500 || r2.status >= 500) unexpected5xx.add(1);
  const ok = r1.status === 200 && r2.status === 402;
  recoveryOkRate.add(ok);
  check(r1, { "recovery mcp 200": (r) => r.status === 200 });
  check(r2, { "recovery challenge 402": (r) => r.status === 402 });
}

function metricStats(data, trendName, countName) {
  const m = data.metrics[trendName];
  const c = data.metrics[countName];
  const count = (c && c.values && c.values.count) || 0;
  if (!m || !m.values) return { p50: 0, p95: 0, p99: 0, avg: 0, count };
  const v = m.values;
  return {
    p50: Number((v.med || 0).toFixed(2)),
    p95: Number((v["p(95)"] || 0).toFixed(2)),
    p99: Number((v["p(99)"] || 0).toFixed(2)),
    avg: Number((v.avg || 0).toFixed(2)),
    count,
  };
}

export function handleSummary(data) {
  const direct = metricStats(data, "direct_mcp_duration", "direct_mcp_count");
  const proxied = metricStats(data, "proxied_mcp_duration", "proxied_mcp_count");
  const ch402 = metricStats(data, "challenge_402_duration", "challenge_402_count");
  const verified = metricStats(data, "verified_paid_duration", "verified_paid_count");
  const spike = metricStats(data, "spike_duration", "spike_count");
  const overheadP95 = Number((proxied.p95 - direct.p95).toFixed(2));
  const err5xx = (data.metrics.unexpected_5xx && data.metrics.unexpected_5xx.values.count) || 0;
  const s429 = (data.metrics.spike_429_count && data.metrics.spike_429_count.values.count) || 0;
  const totalReqs = (data.metrics.http_reqs && data.metrics.http_reqs.values.count) || 0;
  const durationS = (data.state && data.state.testRunDurationMs ? data.state.testRunDurationMs / 1000 : 1);
  const rps = Number((totalReqs / durationS).toFixed(2));
  const recoveryRate = (data.metrics.recovery_ok_rate && data.metrics.recovery_ok_rate.values.rate) || 0;

  const summary = {
    tool: "k6",
    timestamp: new Date().toISOString(),
    total_requests: totalReqs,
    overall_rps: rps,
    unexpected_5xx: err5xx,
    spike_429_count: s429,
    overhead_p95_ms: overheadP95,
    recovery_ok_rate: recoveryRate,
    profiles: {
      direct_mcp_baseline: direct,
      proxied_mcp_free: proxied,
      paid_402_challenge: ch402,
      paid_verified_flow: verified,
      spike_circuit_breaker: spike,
    },
    slo_gates: {
      zero_unexpected_5xx: err5xx === 0,
      p95_overhead_le_20ms: overheadP95 <= 20,
      p95_challenge_le_25ms: ch402.p95 <= 25,
      spike_429_triggered: s429 >= 10,
      recovery_clean: recoveryRate === 1,
    },
  };

  return {
    [SUMMARY_OUT]: JSON.stringify(summary, null, 2),
    stdout: `LOAD_TEST_SUMMARY=${JSON.stringify(summary)}\n`,
  };
}
