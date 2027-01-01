#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

MOCK_PID=""
MOCK_SERVERS_PID=""
PROXY_PID=""
SETTLER_PID=""
SMOKE_CONTAINER="pay402-proxy-prod-smoke"
LOG_DIR="$(mktemp -d)"

cleanup() {
    local status=$?
    docker rm -f "$SMOKE_CONTAINER" >/dev/null 2>&1 || true
    for pid in "$SETTLER_PID" "$PROXY_PID" "$MOCK_SERVERS_PID" "$MOCK_PID"; do
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    if [[ $status -ne 0 ]]; then
        echo "=== E2E PHASE 6 FAILED — dumping service logs ===" >&2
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

export DATABASE_URL="${DATABASE_URL:-postgres://pay402:pay402_dev_password@127.0.0.1:5432/pay402_dev}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
export RPC_URL="${RPC_URL:-http://127.0.0.1:8545}"
export CHAIN_ID="${CHAIN_ID:-84532}"
export PAY402_NETWORK="${PAY402_NETWORK:-base-sepolia}"

# Public Foundry Anvil local dev accounts (LOCAL TESTNET ONLY).
ANVIL_TREASURY="0x70997970C51812dc3A010C7d01b50e0d17dc79C8" # Account #1
ANVIL_RELAYER_PK="0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" # Account #2
ANVIL_RELAYER_ADDR="0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" # Account #2
ANVIL_PAYER_PK="0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" # Account #3
ANVIL_PAYER_ADDR="0x90F79bf6EB2c4f870365E785982E1f101E93b906"
ANVIL_PROVIDER="0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" # Account #4

MOCK_ADDR="127.0.0.1:19096"
PROXY_ADDR="127.0.0.1:18088"
PROXY_METRICS_ADDR="127.0.0.1:19101"
SETTLER_METRICS_ADDR="127.0.0.1:19102"
MOCK_KMS_PORT="19991"
MOCK_WEBHOOK_PORT="19992"
WEBHOOK_LOG="$LOG_DIR/webhook-events.json"

PYTHON_BIN="$ROOT_DIR/packages/sdk-python/.venv/bin/python3"
if [[ ! -x "$PYTHON_BIN" ]]; then
    echo "ERROR: Python SDK venv not found at $PYTHON_BIN (run make sdk-python-test first)" >&2
    exit 1
fi

echo "=== [1/7] Ensuring infra is up & migrations applied ==="
make infra-up
make migrate

echo "=== [2/7] Deploying MockUSDC & PaymentSplitter to local Anvil ==="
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

echo "=== [3/7] Resetting Redis & seeding Phase 6 Capped Beta routes ==="
redis_exec FLUSHDB >/dev/null
psql_exec <<SQL
DELETE FROM settlement_events;
DELETE FROM payment_ledger;
DELETE FROM audit_events WHERE account_id IN (SELECT id FROM accounts WHERE email = 'p6-provider@pay402.local');
DELETE FROM paid_routes WHERE slug LIKE 'p6-%';
DELETE FROM accounts WHERE email = 'p6-provider@pay402.local';

INSERT INTO accounts (email, payout_wallet)
VALUES ('p6-provider@pay402.local', '${ANVIL_PROVIDER}');

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'p6-rest-paid', 'rest', 'http://${MOCK_ADDR}/api/data', 'POST', '/*', NULL, 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'p6-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'p6-rest-overcap', 'rest', 'http://${MOCK_ADDR}/api/data', 'POST', '/*', NULL, 5000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'p6-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'p6-rest-500', 'rest', 'http://${MOCK_ADDR}/fail-500', 'POST', '/*', NULL, 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'p6-provider@pay402.local';
SQL

echo "=== [4/7] Building Rust binaries (before Anvil time sync) ==="
cargo build --bin mock-upstream --bin pay402-proxy --bin pay402-settler

echo "=== [5/7] PROD-03a: Verifying PAY402_ENV=production rejects local_dev signer ==="
set +e
PAY402_ENV=production \
SETTLER_SIGNER_MODE=local_dev \
DATABASE_URL="$DATABASE_URL" \
REDIS_URL="$REDIS_URL" \
RPC_URL="$RPC_URL" \
CHAIN_ID="$CHAIN_ID" \
SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR" \
RELAYER_PRIVATE_KEY="$ANVIL_RELAYER_PK" \
./target/debug/pay402-settler >"$LOG_DIR/settler-prod-guard.log" 2>&1
GUARD_EXIT=$?
set -e
if [[ $GUARD_EXIT -eq 0 ]]; then
    echo "ERROR: pay402-settler MUST refuse startup with PAY402_ENV=production + local_dev!" >&2
    exit 1
fi
grep -qi "local_dev" "$LOG_DIR/settler-prod-guard.log"
echo "[PASS] PROD-03a Production Guard rejected local_dev (exit=${GUARD_EXIT})"

echo "=== [6/7] Launching Mock Upstream, Mock KMS, Mock Webhook, Proxy & AWS-KMS Settler ==="
MOCK_UPSTREAM_BIND_ADDR="$MOCK_ADDR" RUST_LOG=info \
    ./target/debug/mock-upstream >"$LOG_DIR/mock-upstream.log" 2>&1 &
MOCK_PID=$!

"$PYTHON_BIN" tests/scripts/e2e_phase6_driver.py mock_servers \
    "$MOCK_KMS_PORT" "$MOCK_WEBHOOK_PORT" "$ANVIL_RELAYER_PK" "$WEBHOOK_LOG" \
    >"$LOG_DIR/mock-servers.log" 2>&1 &
MOCK_SERVERS_PID=$!

for ((i = 1; i <= 100; i++)); do
    if grep -q "MOCK_SERVERS_READY" "$LOG_DIR/mock-servers.log" 2>/dev/null; then
        break
    fi
    sleep 0.2
done
grep -q "MOCK_SERVERS_READY" "$LOG_DIR/mock-servers.log"

env -u RELAYER_PRIVATE_KEY \
    PROXY_BIND_ADDR="$PROXY_ADDR" \
    PROXY_METRICS_BIND_ADDR="$PROXY_METRICS_ADDR" \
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
    PAY402_BETA_MAX_PER_TX_MICRO_USDC=2000000 \
    PAY402_BETA_GLOBAL_DAILY_CAP_MICRO_USDC=2000000 \
    UPSTREAM_TIMEOUT_SECS=10 \
    RUST_LOG=info \
    ./target/debug/pay402-proxy >"$LOG_DIR/proxy.log" 2>&1 &
PROXY_PID=$!

# Settler runs strictly in production + aws_kms mode with NO RELAYER_PRIVATE_KEY!
env -u RELAYER_PRIVATE_KEY \
    PAY402_ENV=production \
    SETTLER_SIGNER_MODE=aws_kms \
    SETTLER_METRICS_BIND_ADDR="$SETTLER_METRICS_ADDR" \
    DATABASE_URL="$DATABASE_URL" \
    REDIS_URL="$REDIS_URL" \
    RPC_URL="$RPC_URL" \
    CHAIN_ID="$CHAIN_ID" \
    SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR" \
    AWS_KMS_KEY_ID="alias/pay402-e2e-kms" \
    AWS_REGION="us-east-1" \
    AWS_KMS_ENDPOINT_URL="http://127.0.0.1:${MOCK_KMS_PORT}" \
    AWS_ACCESS_KEY_ID="AKIA_E2E_MOCK" \
    AWS_SECRET_ACCESS_KEY="SECRET_E2E_MOCK_VALUE" \
    SETTLER_BETA_MAX_PER_TX_MICRO_USDC=2000000 \
    SETTLER_MIN_ETH_BALANCE_WEI=10000000000000000 \
    MAX_GAS_PRICE_GWEI=50 \
    MAX_SETTLE_RETRIES=3 \
    RETRY_BASE_DELAY_MS=250 \
    RUST_LOG=info \
    ./target/debug/pay402-settler >"$LOG_DIR/settler.log" 2>&1 &
SETTLER_PID=$!

wait_http "http://${MOCK_ADDR}/healthz" "mock-upstream"
wait_http "http://${PROXY_ADDR}/healthz" "pay402-proxy"
wait_http "http://${PROXY_METRICS_ADDR}/healthz" "proxy internal metrics"
wait_http "http://${SETTLER_METRICS_ADDR}/healthz" "settler internal metrics"

# Sync Anvil block timestamp to host clock
NOW_TS="$(date +%s)"
ANVIL_TS_HEX="$(curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["latest",false]}' \
    | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.result.timestamp);')"
ANVIL_TS=$((ANVIL_TS_HEX))
if (( NOW_TS > ANVIL_TS )); then
    curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
        -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"evm_setNextBlockTimestamp\",\"params\":[${NOW_TS}]}" >/dev/null
    curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
        -d '{"jsonrpc":"2.0","id\":3,"method":"evm_mine","params":[]}' >/dev/null
fi

PAYER_START="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
PROVIDER_START="$(balance_of "$USDC_ADDR" "$ANVIL_PROVIDER")"
TREASURY_START="$(balance_of "$USDC_ADDR" "$ANVIL_TREASURY")"

P6_PROXY_URL="http://${PROXY_ADDR}" \
P6_PROXY_METRICS_URL="http://${PROXY_METRICS_ADDR}/metrics" \
P6_SETTLER_METRICS_URL="http://${SETTLER_METRICS_ADDR}/metrics" \
P6_PAYER_PK="$ANVIL_PAYER_PK" \
P6_RELAYER_ADDR="$ANVIL_RELAYER_ADDR" \
P6_WEBHOOK_URL="http://127.0.0.1:${MOCK_WEBHOOK_PORT}/alert" \
P6_WEBHOOK_LOG="$WEBHOOK_LOG" \
"$PYTHON_BIN" tests/scripts/e2e_phase6_driver.py run_scenarios

PAYER_END="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
PROVIDER_END="$(balance_of "$USDC_ADDR" "$ANVIL_PROVIDER")"
TREASURY_END="$(balance_of "$USDC_ADDR" "$ANVIL_TREASURY")"
SPLITTER_END="$(balance_of "$USDC_ADDR" "$SPLITTER_ADDR")"

node -e "
const pDelta = BigInt('${PAYER_START}') - BigInt('${PAYER_END}');
const prDelta = BigInt('${PROVIDER_END}') - BigInt('${PROVIDER_START}');
const tDelta = BigInt('${TREASURY_END}') - BigInt('${TREASURY_START}');
const sp = BigInt('${SPLITTER_END}');
if (pDelta !== 2000000n) throw new Error('payer delta mismatch: ' + pDelta);
if (prDelta !== 1970000n) throw new Error('provider delta mismatch: ' + prDelta);
if (tDelta !== 30000n) throw new Error('treasury delta mismatch: ' + tDelta);
if (sp !== 0n) throw new Error('splitter not zero: ' + sp);
console.log('[PASS] PROD-03b Mock AWS KMS Settlement on Anvil: payer=-2000000 provider=+1970000 treasury=+30000 splitter=0');
"

echo "=== [7/7] PROD-06: Hardened read-only container smoke test & secret-leak audit ==="
docker run -d --name "$SMOKE_CONTAINER" \
    --network "${ANVIL_DOCKER_NETWORK:-infra_default}" \
    --read-only \
    --cap-drop ALL \
    --security-opt no-new-privileges:true \
    --tmpfs /tmp:rw,noexec,nosuid,size=16m \
    -e PROXY_BIND_ADDR=0.0.0.0:8080 \
    -e PROXY_METRICS_BIND_ADDR=0.0.0.0:9101 \
    -e DATABASE_URL="postgres://${POSTGRES_USER:-pay402}:pay402_dev_password@pay402-postgres:5432/${POSTGRES_DB:-pay402_dev}" \
    -e REDIS_URL="redis://pay402-redis:6379" \
    -e RPC_URL="http://pay402-anvil:8545" \
    -e CHAIN_ID="$CHAIN_ID" \
    -e PAY402_NETWORK="$PAY402_NETWORK" \
    -e USDC_CONTRACT_ADDRESS="$USDC_ADDR" \
    -e SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR" \
    -e PAY402_ALLOW_LOCAL_UPSTREAM=false \
    pay402-proxy:prod >/dev/null

HEALTH_OK=0
for ((i = 1; i <= 30; i++)); do
    if docker exec "$SMOKE_CONTAINER" /usr/local/bin/pay402-proxy --healthcheck >/dev/null 2>&1; then
        HEALTH_OK=1
        break
    fi
    sleep 0.5
done
if [[ $HEALTH_OK -ne 1 ]]; then
    echo "ERROR: Hardened pay402-proxy:prod container failed --healthcheck!" >&2
    docker logs "$SMOKE_CONTAINER" >&2 || true
    exit 1
fi
echo "[PASS] PROD-06 Hardened pay402-proxy:prod (--read-only --cap-drop ALL --security-opt no-new-privileges:true) --healthcheck exit 0"

for secret in "$ANVIL_RELAYER_PK" "$ANVIL_PAYER_PK" "SECRET_E2E_MOCK_VALUE"; do
    if grep -q "$secret" "$LOG_DIR"/*.log; then
        echo "ERROR: secret leaked in service logs!" >&2
        exit 1
    fi
done

echo "=== E2E Phase 6 PASSED (PROD-01 through PROD-06, zero secret leaks) ==="

