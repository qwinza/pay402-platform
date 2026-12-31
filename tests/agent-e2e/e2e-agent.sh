#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

MOCK_PID=""
PROXY_PID=""
SETTLER_PID=""
LOG_DIR="$(mktemp -d)"

cleanup() {
    local status=$?
    for pid in "$SETTLER_PID" "$PROXY_PID" "$MOCK_PID"; do
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    if [[ $status -ne 0 ]]; then
        echo "=== AGENT E2E FAILED — dumping service logs ===" >&2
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

balance_of() {
    local usdc="$1"
    local who="$2"
    local data="0x70a08231000000000000000000000000${who#0x}"
    curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
        -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_call\",\"params\":[{\"to\":\"${usdc}\",\"data\":\"${data}\"},\"latest\"]}" \
        | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(BigInt(d.result).toString());'
}

sha256_hex() {
    printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
}

export DATABASE_URL="${DATABASE_URL:-postgres://pay402:pay402_dev_password@127.0.0.1:5432/pay402_dev}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
export RPC_URL="${RPC_URL:-http://127.0.0.1:8545}"
export CHAIN_ID="${CHAIN_ID:-84532}"
export PAY402_NETWORK="${PAY402_NETWORK:-base-sepolia}"

ANVIL_TREASURY="0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
ANVIL_RELAYER_PK="0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"
ANVIL_PAYER_PK="0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
ANVIL_PAYER_ADDR="0x90F79bf6EB2c4f870365E785982E1f101E93b906"
ANVIL_PROVIDER="0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"

AGENT_POLICY_KEY="agp_live_agent_sim_0001"
POLICY_HASH="$(sha256_hex "$AGENT_POLICY_KEY")"

MOCK_ADDR="127.0.0.1:19097"
PROXY_ADDR="127.0.0.1:18087"
PYTHON_BIN="$ROOT_DIR/packages/sdk-python/.venv/bin/python3"

if [[ ! -x "$PYTHON_BIN" ]]; then
    echo "ERROR: Python SDK venv not found at $PYTHON_BIN" >&2
    exit 1
fi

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
export USDC_CONTRACT_ADDRESS="$USDC_ADDR"
export SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR"

echo "=== [3/6] Resetting Redis & seeding agent MCP routes/policy ==="
redis_exec FLUSHDB >/dev/null

psql_exec <<SQL
DELETE FROM settlement_events;
DELETE FROM payment_ledger;
DELETE FROM audit_events WHERE account_id IN (SELECT id FROM accounts WHERE email = 'agent-e2e@pay402.local');
DELETE FROM agent_policies WHERE name = 'agent-e2e-policy';
DELETE FROM paid_routes WHERE slug LIKE 'agent-mcp-%';
DELETE FROM accounts WHERE email = 'agent-e2e@pay402.local';

INSERT INTO accounts (email, payout_wallet)
VALUES ('agent-e2e@pay402.local', '${ANVIL_PROVIDER}');

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'agent-mcp-weather', 'mcp', 'http://${MOCK_ADDR}/mcp-agent', 'POST', NULL, 'weather_lookup', 500000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'agent-e2e@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'agent-mcp-market', 'mcp', 'http://${MOCK_ADDR}/mcp-agent', 'POST', NULL, 'market_summary', 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'agent-e2e@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'agent-mcp-expensive', 'mcp', 'http://${MOCK_ADDR}/mcp-agent', 'POST', NULL, 'expensive_report', 5000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'agent-e2e@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'agent-e2e-policy', '${ANVIL_PAYER_ADDR}', '${POLICY_HASH}', 2000000, 10000000, 60, 1, ARRAY['agent-mcp-weather', 'agent-mcp-market', 'agent-mcp-expensive']::TEXT[], FALSE
FROM accounts WHERE email = 'agent-e2e@pay402.local';
SQL

echo "=== [4/6] Building Rust services (before Anvil time sync) ==="
cargo build --bin mock-upstream --bin pay402-proxy --bin pay402-settler

echo "=== [5/6] Launching services (proxy isolated without RELAYER_PRIVATE_KEY) ==="
MOCK_UPSTREAM_BIND_ADDR="$MOCK_ADDR" RUST_LOG=info \
    ./target/debug/mock-upstream >"$LOG_DIR/mock-upstream.log" 2>&1 &
MOCK_PID=$!

env -u RELAYER_PRIVATE_KEY \
    PROXY_BIND_ADDR="$PROXY_ADDR" \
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
    PAY402_REQUIRE_AGENT_POLICY=true \
    UPSTREAM_TIMEOUT_SECS=10 \
    RUST_LOG=info \
    ./target/debug/pay402-proxy >"$LOG_DIR/proxy.log" 2>&1 &
PROXY_PID=$!

DATABASE_URL="$DATABASE_URL" \
    REDIS_URL="$REDIS_URL" \
    RPC_URL="$RPC_URL" \
    CHAIN_ID="$CHAIN_ID" \
    SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR" \
    RELAYER_PRIVATE_KEY="$ANVIL_RELAYER_PK" \
    MAX_GAS_PRICE_GWEI=50 \
    MAX_SETTLE_RETRIES=3 \
    RETRY_BASE_DELAY_MS=250 \
    RUST_LOG=info \
    ./target/debug/pay402-settler >"$LOG_DIR/settler.log" 2>&1 &
SETTLER_PID=$!

wait_http "http://${MOCK_ADDR}/healthz" "mock-upstream"
wait_http "http://${PROXY_ADDR}/healthz" "pay402-proxy"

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

PAYER_START="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
PROVIDER_START="$(balance_of "$USDC_ADDR" "$ANVIL_PROVIDER")"
TREASURY_START="$(balance_of "$USDC_ADDR" "$ANVIL_TREASURY")"

echo "=== [6/6] Running Autonomous AI Agent simulation & verifying Anvil settlement ==="
SIM_OUT="$(AGENT_PROXY_URL="http://${PROXY_ADDR}" \
    AGENT_MOCK_URL="http://${MOCK_ADDR}" \
    AGENT_PAYER_PK="$ANVIL_PAYER_PK" \
    AGENT_POLICY_KEY="$AGENT_POLICY_KEY" \
    "$PYTHON_BIN" tests/agent-e2e/agent_simulation.py)"
echo "$SIM_OUT"

REPORT_JSON="$(echo "$SIM_OUT" | sed -n 's/^AGENT_SIMULATION_REPORT=//p')"
LEDGER_IDS="$(echo "$REPORT_JSON" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.all_authorized_ledger_ids.join(" "));')"
EXPECTED_TOTAL="$(echo "$REPORT_JSON" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.total_expected_micro);')"

for lid in $LEDGER_IDS; do
    for ((i = 1; i <= 80; i++)); do
        st="$(psql_exec -tA -c "SELECT latest_status FROM v_payment_ledger_latest WHERE id = '${lid}'")"
        if [[ "$st" == "settled" ]]; then
            break
        fi
        if [[ "$st" == "manual_review" ]]; then
            echo "ERROR: ledger $lid entered manual_review" >&2
            exit 1
        fi
        sleep 0.25
    done
    test "$(psql_exec -tA -c "SELECT latest_status FROM v_payment_ledger_latest WHERE id = '${lid}'")" = "settled"
done

PAYER_END="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
PROVIDER_END="$(balance_of "$USDC_ADDR" "$ANVIL_PROVIDER")"
TREASURY_END="$(balance_of "$USDC_ADDR" "$ANVIL_TREASURY")"
SPLITTER_END="$(balance_of "$USDC_ADDR" "$SPLITTER_ADDR")"

node -e "
const exp = BigInt('${EXPECTED_TOTAL}');
const fee = (exp * 150n) / 10000n;
const prov = exp - fee;
const pDelta = BigInt('${PAYER_START}') - BigInt('${PAYER_END}');
const prDelta = BigInt('${PROVIDER_END}') - BigInt('${PROVIDER_START}');
const tDelta = BigInt('${TREASURY_END}') - BigInt('${TREASURY_START}');
const sp = BigInt('${SPLITTER_END}');
if (pDelta !== exp) throw new Error('payer delta mismatch: ' + pDelta + ' vs ' + exp);
if (prDelta !== prov) throw new Error('provider delta mismatch: ' + prDelta + ' vs ' + prov);
if (tDelta !== fee) throw new Error('treasury delta mismatch: ' + tDelta + ' vs ' + fee);
if (sp !== 0n) throw new Error('splitter not zero: ' + sp);
console.log('Agent Anvil settlement verified: spent=' + pDelta + ' provider=+' + prDelta + ' treasury=+' + tDelta + ' splitter=0');
"

for secret in "$ANVIL_RELAYER_PK" "$ANVIL_PAYER_PK" "$AGENT_POLICY_KEY"; do
    if grep -q "$secret" "$LOG_DIR"/*.log; then
        echo "ERROR: secret leaked in service logs!" >&2
        exit 1
    fi
done

echo "=== E2E AGENT SIMULATION PASSED ==="

