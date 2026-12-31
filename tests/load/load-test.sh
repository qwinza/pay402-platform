#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

MOCK_PID=""
PROXY_PID=""
LOG_DIR="$(mktemp -d)"
PREPARED_FILE="$ROOT_DIR/tests/load/prepared-payments.json"
SUMMARY_FILE="$ROOT_DIR/tests/load/last-run-summary.json"

cleanup() {
    local status=$?
    for pid in "$PROXY_PID" "$MOCK_PID"; do
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    rm -f "$PREPARED_FILE"
    if [[ $status -ne 0 ]]; then
        echo "=== LOAD TEST FAILED — dumping service logs ===" >&2
        for f in "$LOG_DIR"/*.log; do
            [[ -f "$f" ]] || continue
            echo "--- $f ---" >&2
            tail -n 60 "$f" >&2 || true
        done
    fi
    rm -rf "$LOG_DIR"
    exit "$status"
}
trap cleanup EXIT

wait_http() {
    local url="$1"
    local name="$2"
    for ((i = 1; i <= 60; i++)); do
        if curl -sf "$url" >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.25
    done
    echo "ERROR: Timed out waiting for $name at $url" >&2
    return 1
}

psql_exec() {
    docker compose -f infra/docker-compose.yml exec -T postgres \
        psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-pay402}" -d "${POSTGRES_DB:-pay402_dev}" "$@"
}

redis_exec() {
    docker compose -f infra/docker-compose.yml exec -T redis redis-cli "$@"
}

sha256_hex() {
    printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
}

export DATABASE_URL="${DATABASE_URL:-postgres://pay402:pay402_dev_password@127.0.0.1:5432/pay402_dev}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
export RPC_URL="${RPC_URL:-http://127.0.0.1:8545}"
export CHAIN_ID="${CHAIN_ID:-84532}"
export PAY402_NETWORK="${PAY402_NETWORK:-base-sepolia}"

ANVIL_PAYER_PK="0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
ANVIL_PAYER_ADDR="0x90F79bf6EB2c4f870365E785982E1f101E93b906"
ANVIL_PROVIDER="0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"

LOAD_SPIKE_KEY="agp_live_load_spike_0001"
LOAD_PAID_KEY="agp_live_load_paid_0002"
SPIKE_HASH="$(sha256_hex "$LOAD_SPIKE_KEY")"
PAID_HASH="$(sha256_hex "$LOAD_PAID_KEY")"

MOCK_PORT="19096"
PROXY_PORT="18086"
PYTHON_BIN="$ROOT_DIR/packages/sdk-python/.venv/bin/python3"

# Determine load tool (host k6 -> Docker grafana/k6 -> Python asyncio fallback).
USE_TOOL="python-fallback"
BIND_HOST="127.0.0.1"
TARGET_HOST="127.0.0.1"

if command -v k6 >/dev/null 2>&1; then
    USE_TOOL="k6-host"
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    if docker image inspect grafana/k6:latest >/dev/null 2>&1 || docker pull grafana/k6:latest >/dev/null 2>&1; then
        USE_TOOL="k6-docker"
        BIND_HOST="0.0.0.0"
        TARGET_HOST="host.docker.internal"
    fi
fi
echo "Selected load test runner: ${USE_TOOL}"

echo "=== [1/6] Ensuring infra is up & migrations applied ==="
make infra-up
make migrate

echo "=== [2/6] Deploying MockUSDC & PaymentSplitter to local Anvil ==="
DEPLOY_OUT="$(make contracts-deploy-local)"
echo "$DEPLOY_OUT"
USDC_ADDR="$(echo "$DEPLOY_OUT" | awk '/MockUSDC:/ {print $NF}' | tail -n 1)"
SPLITTER_ADDR="$(echo "$DEPLOY_OUT" | awk '/PaymentSplitter:/ {print $NF}' | tail -n 1)"
if [[ -z "$USDC_ADDR" || -z "$SPLITTER_ADDR" ]]; then
    echo "ERROR: Failed to extract deployed contract addresses." >&2
    exit 1
fi

echo "=== [3/6] Resetting Redis & seeding load test routes/policies ==="
redis_exec FLUSHDB >/dev/null

psql_exec <<SQL
DELETE FROM settlement_events;
DELETE FROM payment_ledger;
DELETE FROM audit_events WHERE account_id IN (SELECT id FROM accounts WHERE email = 'load-test@pay402.local');
DELETE FROM agent_policies WHERE name LIKE 'load-%';
DELETE FROM paid_routes WHERE slug LIKE 'load-%';
DELETE FROM accounts WHERE email = 'load-test@pay402.local';

INSERT INTO accounts (email, payout_wallet)
VALUES ('load-test@pay402.local', '${ANVIL_PROVIDER}');

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'load-mcp-free', 'mcp', 'http://127.0.0.1:${MOCK_PORT}/mcp', 'POST', NULL, 'weather_lookup', 100000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'load-test@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'load-rest-paid', 'rest', 'http://127.0.0.1:${MOCK_PORT}/api/data', 'POST', '/*', NULL, 100000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'load-test@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'load-rest-spike', 'rest', 'http://127.0.0.1:${MOCK_PORT}/api/data', 'POST', '/*', NULL, 100000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'load-test@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'load-spike-policy', '${ANVIL_PAYER_ADDR}', '${SPIKE_HASH}', 1000000, 100000000, 20, 5, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'load-test@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'load-paid-policy', '${ANVIL_PAYER_ADDR}', '${PAID_HASH}', 1000000, 100000000, 500, 500, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'load-test@pay402.local';
SQL

echo "=== [4/6] Building release binaries (mock-upstream & pay402-proxy) ==="
cargo build --release --bin mock-upstream --bin pay402-proxy

echo "=== [5/6] Launching release mock-upstream & pay402-proxy (isolated) ==="
MOCK_UPSTREAM_BIND_ADDR="${BIND_HOST}:${MOCK_PORT}" RUST_LOG=warn \
    ./target/release/mock-upstream >"$LOG_DIR/mock-upstream.log" 2>&1 &
MOCK_PID=$!

env -u RELAYER_PRIVATE_KEY \
    PROXY_BIND_ADDR="${BIND_HOST}:${PROXY_PORT}" \
    DATABASE_URL="$DATABASE_URL" \
    REDIS_URL="$REDIS_URL" \
    RPC_URL="$RPC_URL" \
    CHAIN_ID="$CHAIN_ID" \
    PAY402_NETWORK="$PAY402_NETWORK" \
    USDC_CONTRACT_ADDRESS="$USDC_ADDR" \
    SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR" \
    USDC_EIP712_NAME="USD Coin" \
    USDC_EIP712_VERSION="2" \
    PAY402_ALLOW_LOCAL_UPSTREAM=true \
    PAY402_REQUIRE_AGENT_POLICY=false \
    UPSTREAM_TIMEOUT_SECS=10 \
    RUST_LOG=warn \
    ./target/release/pay402-proxy >"$LOG_DIR/proxy.log" 2>&1 &
PROXY_PID=$!

wait_http "http://127.0.0.1:${MOCK_PORT}/healthz" "mock-upstream"
wait_http "http://127.0.0.1:${PROXY_PORT}/healthz" "pay402-proxy"

# Sync Anvil time and pre-sign 40 unique EIP-3009 proofs for Profile 2b.
NOW_TS="$(date +%s)"
ANVIL_TS_HEX="$(curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["latest",false]}' \
    | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.result.timestamp);')"
ANVIL_TS=$((ANVIL_TS_HEX))
if (( NOW_TS > ANVIL_TS )); then
    curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
        -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"evm_setNextBlockTimestamp\",\"params\":[${NOW_TS}]}" >/dev/null
    curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
        -d '{"jsonrpc":"2.0","id":3,"method":"evm_mine","params":[]}' >/dev/null
fi

LOAD_PROXY_LOCAL="http://127.0.0.1:${PROXY_PORT}" \
LOAD_PAYER_PK="$ANVIL_PAYER_PK" \
LOAD_PAID_KEY="$LOAD_PAID_KEY" \
LOAD_SPIKE_KEY="$LOAD_SPIKE_KEY" \
PREPARED_OUT="$PREPARED_FILE" \
"$PYTHON_BIN" - <<'PY'
import json, os, sys
from pathlib import Path
import httpx

sys.path.insert(0, str(Path("packages/sdk-python/src").resolve()))
from pay402_agent import (
    HEADER_AGENT_POLICY_KEY,
    HEADER_PAYMENT_REQUIRED,
    PaymentChallenge,
    sign_receive_with_authorization,
)

proxy = os.environ["LOAD_PROXY_LOCAL"]
pk = os.environ["LOAD_PAYER_PK"]
paid_key = os.environ["LOAD_PAID_KEY"]
spike_key = os.environ["LOAD_SPIKE_KEY"]

paid_items = []
spike_items = []
with httpx.Client(timeout=10.0) as client:
    for i in range(40):
        body = json.dumps({"load_paid_idx": i}, separators=(",", ":"))
        r = client.post(
            f"{proxy}/p/load-rest-paid",
            headers={"Content-Type": "application/json", HEADER_AGENT_POLICY_KEY: paid_key},
            content=body.encode("utf-8"),
        )
        assert r.status_code == 402, f"prepare paid {i} failed: {r.status_code}"
        ch = PaymentChallenge.from_header(r.headers[HEADER_PAYMENT_REQUIRED])
        x_pay = sign_receive_with_authorization(pk, ch)
        paid_items.append({"body": body, "x_payment": x_pay})

    spike_body = json.dumps({"spike_loop": True}, separators=(",", ":"))
    for i in range(20):
        r = client.post(
            f"{proxy}/p/load-rest-spike",
            headers={"Content-Type": "application/json", HEADER_AGENT_POLICY_KEY: spike_key},
            content=spike_body.encode("utf-8"),
        )
        assert r.status_code == 402, f"prepare spike {i} failed: {r.status_code}"
        ch = PaymentChallenge.from_header(r.headers[HEADER_PAYMENT_REQUIRED])
        x_pay = sign_receive_with_authorization(pk, ch)
        spike_items.append({"body": spike_body, "x_payment": x_pay})

Path(os.environ["PREPARED_OUT"]).write_text(json.dumps({"paid": paid_items, "spike": spike_items}))
print(f"Prepared {len(paid_items)} paid + {len(spike_items)} spike pre-signed EIP-3009 payments.")
PY

echo "=== [6/6] Running load test via ${USE_TOOL} ==="
if [[ "$USE_TOOL" == "k6-host" ]]; then
    DIRECT_UPSTREAM_URL="http://${TARGET_HOST}:${MOCK_PORT}" \
    PROXY_URL="http://${TARGET_HOST}:${PROXY_PORT}" \
    PREPARED_PAYMENTS_FILE="$PREPARED_FILE" \
    SUMMARY_OUT="$SUMMARY_FILE" \
    LOAD_SPIKE_POLICY_KEY="$LOAD_SPIKE_KEY" \
    LOAD_PAID_POLICY_KEY="$LOAD_PAID_KEY" \
    k6 run tests/load/proxy_load.js
elif [[ "$USE_TOOL" == "k6-docker" ]]; then
    docker run --rm --add-host=host.docker.internal:host-gateway \
        -v "$ROOT_DIR/tests/load:/work" \
        -e "DIRECT_UPSTREAM_URL=http://${TARGET_HOST}:${MOCK_PORT}" \
        -e "PROXY_URL=http://${TARGET_HOST}:${PROXY_PORT}" \
        -e "PREPARED_PAYMENTS_FILE=/work/prepared-payments.json" \
        -e "SUMMARY_OUT=/work/last-run-summary.json" \
        -e "LOAD_SPIKE_POLICY_KEY=${LOAD_SPIKE_KEY}" \
        -e "LOAD_PAID_POLICY_KEY=${LOAD_PAID_KEY}" \
        grafana/k6:latest run /work/proxy_load.js
else
    DIRECT_UPSTREAM_URL="http://127.0.0.1:${MOCK_PORT}" \
    PROXY_URL="http://127.0.0.1:${PROXY_PORT}" \
    PREPARED_PAYMENTS_FILE="$PREPARED_FILE" \
    SUMMARY_OUT="$SUMMARY_FILE" \
    LOAD_SPIKE_POLICY_KEY="$LOAD_SPIKE_KEY" \
    LOAD_PAID_POLICY_KEY="$LOAD_PAID_KEY" \
    "$PYTHON_BIN" - <<'PY'
import asyncio, json, math, os, time
from datetime import datetime, timezone
from pathlib import Path
import httpx

direct_base = os.environ["DIRECT_UPSTREAM_URL"]
proxy_base = os.environ["PROXY_URL"]
spike_key = os.environ["LOAD_SPIKE_POLICY_KEY"]
paid_key = os.environ["LOAD_PAID_POLICY_KEY"]
prepared = json.loads(Path(os.environ["PREPARED_PAYMENTS_FILE"]).read_text())
mcp_body = b'{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

def stats(samples_ms):
    if not samples_ms:
        return {"p50": 0, "p95": 0, "p99": 0, "avg": 0, "count": 0}
    s = sorted(samples_ms)
    def pct(p):
        k = max(0, min(len(s) - 1, math.ceil(p * len(s)) - 1))
        return round(s[k], 2)
    return {"p50": pct(0.50), "p95": pct(0.95), "p99": pct(0.99), "avg": round(sum(s) / len(s), 2), "count": len(s)}

async def run_profile(url, body, headers, vus, duration_s, expected_fn):
    samples = []
    err5xx = 0
    end = time.monotonic() + duration_s
    limits = httpx.Limits(max_connections=max(vus * 2, 50), max_keepalive_connections=max(vus * 2, 50))
    async with httpx.AsyncClient(timeout=10.0, limits=limits) as client:
        async def worker():
            nonlocal err5xx
            while time.monotonic() < end:
                t0 = time.perf_counter()
                r = await client.post(url, content=body, headers=headers)
                dt = (time.perf_counter() - t0) * 1000.0
                samples.append(dt)
                if r.status_code >= 500:
                    err5xx += 1
                assert expected_fn(r.status_code), f"unexpected status {r.status_code} at {url}"
        await asyncio.gather(*(worker() for _ in range(vus)))
    return stats(samples), err5xx

async def main():
    t_start = time.monotonic()
    total_5xx = 0
    direct, e = await run_profile(f"{direct_base}/mcp", mcp_body, {"Content-Type": "application/json"}, 20, 6.0, lambda c: c == 200)
    total_5xx += e
    proxied, e = await run_profile(f"{proxy_base}/mcp/load-mcp-free", mcp_body, {"Content-Type": "application/json"}, 20, 6.0, lambda c: c == 200)
    total_5xx += e
    ch402, e = await run_profile(f"{proxy_base}/p/load-rest-paid", b'{"load":true}', {"Content-Type": "application/json"}, 20, 6.0, lambda c: c == 402)
    total_5xx += e

    paid_samples = []
    async with httpx.AsyncClient(timeout=10.0, limits=httpx.Limits(max_connections=40)) as client:
        async def pay_one(item):
            nonlocal total_5xx
            t0 = time.perf_counter()
            r = await client.post(f"{proxy_base}/p/load-rest-paid", content=item["body"].encode("utf-8"), headers={"Content-Type": "application/json", "X-AGENT-POLICY-KEY": paid_key, "X-PAYMENT": item["x_payment"]})
            paid_samples.append((time.perf_counter() - t0) * 1000.0)
            if r.status_code >= 500:
                total_5xx += 1
            assert r.status_code == 200, f"verified paid got {r.status_code}"
        await asyncio.gather(*(pay_one(it) for it in prepared))
    verified = stats(paid_samples)

    spike, e = await run_profile(f"{proxy_base}/p/load-rest-spike", b'{"spike":1}', {"Content-Type": "application/json", "X-AGENT-POLICY-KEY": spike_key}, 30, 4.0, lambda c: c < 500)
    total_5xx += e

    rec_ok = 0
    async with httpx.AsyncClient(timeout=5.0) as client:
        for _ in range(10):
            r1 = await client.post(f"{proxy_base}/mcp/load-mcp-free", content=mcp_body, headers={"Content-Type": "application/json"})
            r2 = await client.post(f"{proxy_base}/p/load-rest-paid", content=b'{"recover":true}', headers={"Content-Type": "application/json"})
            if r1.status_code == 200 and r2.status_code == 402:
                rec_ok += 1
    recovery_rate = rec_ok / 10.0
    total_reqs = direct["count"] + proxied["count"] + ch402["count"] + verified["count"] + spike["count"] + 20
    elapsed = max(time.monotonic() - t_start, 0.001)
    overhead_p95 = round(proxied["p95"] - direct["p95"], 2)
    summary = {
        "tool": "python-asyncio-fallback",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "total_requests": total_reqs,
        "overall_rps": round(total_reqs / elapsed, 2),
        "unexpected_5xx": total_5xx,
        "overhead_p95_ms": overhead_p95,
        "recovery_ok_rate": recovery_rate,
        "profiles": {
            "direct_mcp_baseline": direct,
            "proxied_mcp_free": proxied,
            "paid_402_challenge": ch402,
            "paid_verified_flow": verified,
            "spike_circuit_breaker": spike,
        },
        "slo_gates": {
            "zero_unexpected_5xx": total_5xx == 0,
            "p95_overhead_le_20ms": overhead_p95 <= 20,
            "p95_challenge_le_25ms": ch402["p95"] <= 25,
            "recovery_clean": recovery_rate == 1.0,
        },
    }
    Path(os.environ["SUMMARY_OUT"]).write_text(json.dumps(summary, indent=2))
    print("LOAD_TEST_SUMMARY=" + json.dumps(summary))

asyncio.run(main())
PY
fi

echo "=== Validating SLO Gates in ${SUMMARY_FILE} ==="
test -f "$SUMMARY_FILE"
node -e '
const fs = require("fs");
const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
console.log(JSON.stringify(s, null, 2));
if (!s.slo_gates.zero_unexpected_5xx) throw new Error("SLO FAILED: unexpected_5xx=" + s.unexpected_5xx);
if (!s.slo_gates.p95_overhead_le_20ms) throw new Error("SLO FAILED: overhead_p95_ms=" + s.overhead_p95_ms);
if (!s.slo_gates.p95_challenge_le_25ms) throw new Error("SLO FAILED: challenge_402 p95=" + s.profiles.paid_402_challenge.p95);
if (!s.slo_gates.spike_429_triggered) throw new Error("SLO FAILED: spike_429_count=" + s.spike_429_count);
if (!s.slo_gates.recovery_clean) throw new Error("SLO FAILED: recovery_ok_rate=" + s.recovery_ok_rate);
console.log("=== ALL LOAD TEST SLO GATES PASSED (" + s.tool + ") ===");
' "$SUMMARY_FILE"

