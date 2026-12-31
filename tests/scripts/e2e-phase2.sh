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
        echo "=== E2E FAILED — dumping service logs ===" >&2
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
    local tries=40
    for ((i = 1; i <= tries; i++)); do
        if curl -sf "$url" >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.25
    done
    echo "ERROR: Timed out waiting for $name at $url" >&2
    return 1
}

export DATABASE_URL="${DATABASE_URL:-postgres://pay402:pay402_dev_password@127.0.0.1:5432/pay402_dev}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
export RPC_URL="${RPC_URL:-http://127.0.0.1:8545}"
export CHAIN_ID="${CHAIN_ID:-84532}"
export PAY402_NETWORK="${PAY402_NETWORK:-base-sepolia}"

# Public Foundry Anvil local dev accounts (LOCAL TESTNET ONLY — never use on mainnet/testnet).
ANVIL_TREASURY="0x70997970C51812dc3A010C7d01b50e0d17dc79C8" # Account #1
ANVIL_RELAYER_PK="0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" # Account #2
ANVIL_PAYER_PK="0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" # Account #3
ANVIL_PROVIDER="0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" # Account #4

MOCK_ADDR="127.0.0.1:19090"
PROXY_ADDR="127.0.0.1:18080"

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
echo "Deployed MockUSDC=$USDC_ADDR PaymentSplitter=$SPLITTER_ADDR"

echo "=== [3/6] Resetting E2E Redis keys & seeding PostgreSQL routes ==="
docker compose -f infra/docker-compose.yml exec -T redis \
    redis-cli DEL stream:settlements stream:settlements:dlq >/dev/null
docker compose -f infra/docker-compose.yml exec -T redis \
    sh -c 'redis-cli --scan --pattern "fw:*" | xargs -r redis-cli DEL >/dev/null'

PHASE2_POLICY_KEY_HASH="$(printf '%s' 'pk_live_super_secret_should_strip' | shasum -a 256 | awk '{print $1}')"
ANVIL_PAYER_ADDR="0x90F79bf6EB2c4f870365E785982E1f101E93b906"

docker compose -f infra/docker-compose.yml exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-pay402}" -d "${POSTGRES_DB:-pay402_dev}" <<SQL
DELETE FROM settlement_events;
DELETE FROM payment_ledger;
DELETE FROM audit_events WHERE account_id IN (SELECT id FROM accounts WHERE email = 'e2e-phase2@pay402.local');
DELETE FROM agent_policies WHERE name = 'e2e-phase2-policy';
DELETE FROM paid_routes WHERE slug IN ('e2e-rest-paid', 'e2e-mcp-paid', 'e2e-rest-500');
DELETE FROM accounts WHERE email = 'e2e-phase2@pay402.local';

INSERT INTO accounts (email, payout_wallet)
VALUES ('e2e-phase2@pay402.local', '${ANVIL_PROVIDER}');

INSERT INTO agent_policies (
    account_id, name, agent_wallet, policy_api_key_hash,
    max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s,
    allowed_route_slugs, is_frozen
)
SELECT id, 'e2e-phase2-policy', '${ANVIL_PAYER_ADDR}', '${PHASE2_POLICY_KEY_HASH}',
       5000000, 50000000, 60, 20, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'e2e-phase2@pay402.local';

INSERT INTO paid_routes (
    account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name,
    price_micro_usdc, platform_fee_bps, network, is_active
)
SELECT id, 'e2e-rest-paid', 'rest', 'http://${MOCK_ADDR}/api/data', 'POST', '/*', NULL,
       1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'e2e-phase2@pay402.local';

INSERT INTO paid_routes (
    account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name,
    price_micro_usdc, platform_fee_bps, network, is_active
)
SELECT id, 'e2e-mcp-paid', 'mcp', 'http://${MOCK_ADDR}/mcp', 'POST', NULL, 'weather_lookup',
       1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'e2e-phase2@pay402.local';

INSERT INTO paid_routes (
    account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name,
    price_micro_usdc, platform_fee_bps, network, is_active
)
SELECT id, 'e2e-rest-500', 'rest', 'http://${MOCK_ADDR}/fail-500', 'POST', '/*', NULL,
       1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'e2e-phase2@pay402.local';
SQL

echo "=== [4/6] Building mock-upstream, pay402-proxy, pay402-settler, and e2e test binary ==="
cargo build --bin mock-upstream --bin pay402-proxy --bin pay402-settler
cargo test --package pay402-settler --test e2e_phase2 --no-run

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
sleep 0.5
if ! kill -0 "$SETTLER_PID" 2>/dev/null; then
    echo "ERROR: pay402-settler exited prematurely." >&2
    exit 1
fi

echo "=== [6/6] Syncing Anvil timestamp & running E2E Phase 2 suite (6 scenarios) ==="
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
    echo "Synced Anvil block.timestamp from ${ANVIL_TS} to ${NOW_TS}"
fi

E2E_PROXY_URL="http://${PROXY_ADDR}" \
    DATABASE_URL="$DATABASE_URL" \
    REDIS_URL="$REDIS_URL" \
    RPC_URL="$RPC_URL" \
    USDC_CONTRACT_ADDRESS="$USDC_ADDR" \
    SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR" \
    E2E_PAYER_PRIVATE_KEY="$ANVIL_PAYER_PK" \
    E2E_PROVIDER_ADDRESS="$ANVIL_PROVIDER" \
    E2E_TREASURY_ADDRESS="$ANVIL_TREASURY" \
    cargo test --package pay402-settler --test e2e_phase2 -- --ignored --nocapture

echo "=== Checking zero secret leakage in proxy logs ==="
if grep -q "$ANVIL_RELAYER_PK" "$LOG_DIR/proxy.log" "$LOG_DIR/settler.log"; then
    echo "ERROR: RELAYER_PRIVATE_KEY leaked in logs!" >&2
    exit 1
fi
if grep -q "pk_live_super_secret_should_strip" "$LOG_DIR/proxy.log" "$LOG_DIR/settler.log"; then
    echo "ERROR: X-AGENT-POLICY-KEY leaked in logs!" >&2
    exit 1
fi

echo "=== E2E Phase 2 PASSED ==="

