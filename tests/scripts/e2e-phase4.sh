#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

MOCK_PID=""
PROXY_PID=""
SETTLER_PID=""
DASHBOARD_PID=""
LOG_DIR="$(mktemp -d)"

cleanup() {
    local status=$?
    for pid in "$DASHBOARD_PID" "$SETTLER_PID" "$PROXY_PID" "$MOCK_PID"; do
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    if [[ $status -ne 0 ]]; then
        echo "=== E2E PHASE 4 FAILED — dumping service logs ===" >&2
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
ANVIL_PAYER_PK="0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" # Account #3
ANVIL_PAYER_ADDR="0x90F79bf6EB2c4f870365E785982E1f101E93b906"
ANVIL_PROVIDER="0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" # Account #4
ANVIL_PROVIDER_ALT="0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc" # Account #5

MOCK_ADDR="127.0.0.1:19092"
PROXY_ADDR="127.0.0.1:18082"
DASHBOARD_PORT="13004"
DASHBOARD_URL="http://127.0.0.1:${DASHBOARD_PORT}"
KEY_CAPTURE_FILE="$LOG_DIR/policy-keys.txt"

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
echo "Deployed MockUSDC=$USDC_ADDR PaymentSplitter=$SPLITTER_ADDR"

echo "=== [3/7] Resetting dev Redis & Phase 4 database state ==="
redis_exec FLUSHDB >/dev/null

psql_exec <<SQL
DELETE FROM settlement_events;
DELETE FROM payment_ledger;
DELETE FROM audit_events WHERE account_id IN (SELECT id FROM accounts WHERE email LIKE 'p4-%@pay402.local')
    OR metadata->>'email' LIKE 'p4-%@pay402.local';
DELETE FROM sessions WHERE account_id IN (SELECT id FROM accounts WHERE email LIKE 'p4-%@pay402.local');
DELETE FROM agent_policies WHERE account_id IN (SELECT id FROM accounts WHERE email LIKE 'p4-%@pay402.local');
DELETE FROM paid_routes WHERE account_id IN (SELECT id FROM accounts WHERE email LIKE 'p4-%@pay402.local')
    OR slug = 'p4-mcp-weather';
DELETE FROM accounts WHERE email LIKE 'p4-%@pay402.local';
SQL

echo "=== [4/7] Building Rust services, TypeScript SDK & Next.js Dashboard (before Anvil time sync) ==="
cargo build --bin mock-upstream --bin pay402-proxy --bin pay402-settler
(cd packages/sdk-ts && npm run build)
(cd apps/dashboard && npm run build)

echo "=== [5/7] Launching services (proxy & dashboard strictly isolated from RELAYER_PRIVATE_KEY) ==="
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

(
    cd apps/dashboard && \
    exec env -u RELAYER_PRIVATE_KEY \
        NODE_ENV=production \
        DATABASE_URL="$DATABASE_URL" \
        REDIS_URL="$REDIS_URL" \
        PAY402_GATEWAY_PUBLIC_URL="http://${PROXY_ADDR}" \
        PAY402_DEFAULT_NETWORK="$PAY402_NETWORK" \
        PAY402_ALLOW_LOCAL_UPSTREAM=true \
        PAY402_COOKIE_SECURE=false \
        PAY402_AUTH_LOGIN_MAX_PER_MIN=5 \
        npx next start -H 127.0.0.1 -p "$DASHBOARD_PORT"
) >"$LOG_DIR/dashboard.log" 2>&1 &
DASHBOARD_PID=$!

wait_http "http://${MOCK_ADDR}/healthz" "mock-upstream"
wait_http "http://${PROXY_ADDR}/healthz" "pay402-proxy"
wait_http "${DASHBOARD_URL}/api/healthz" "pay402-dashboard"
sleep 0.5
if ! kill -0 "$SETTLER_PID" 2>/dev/null; then
    echo "ERROR: pay402-settler exited prematurely." >&2
    exit 1
fi

echo "=== [6/7] Syncing Anvil timestamp & running all 7 E2E Phase 4 scenarios ==="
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

PAYER_START="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
PROVIDER_START="$(balance_of "$USDC_ADDR" "$ANVIL_PROVIDER")"
TREASURY_START="$(balance_of "$USDC_ADDR" "$ANVIL_TREASURY")"
SPLITTER_START="$(balance_of "$USDC_ADDR" "$SPLITTER_ADDR")"
echo "Initial Anvil balances: payer=${PAYER_START} provider=${PROVIDER_START} treasury=${TREASURY_START} splitter=${SPLITTER_START}"

E2E_DASHBOARD_URL="$DASHBOARD_URL" \
E2E_PROXY_URL="http://${PROXY_ADDR}" \
E2E_MOCK_URL="http://${MOCK_ADDR}" \
E2E_PAYER_PRIVATE_KEY="$ANVIL_PAYER_PK" \
E2E_PAYER_ADDR="$ANVIL_PAYER_ADDR" \
E2E_PROVIDER_ADDR="$ANVIL_PROVIDER" \
E2E_PROVIDER_ALT_ADDR="$ANVIL_PROVIDER_ALT" \
E2E_KEY_CAPTURE_FILE="$KEY_CAPTURE_FILE" \
node tests/scripts/e2e_phase4_driver.mjs

echo "=== [7/7] Verifying exact Anvil balances, Redis state & zero-leak DB/log audit ==="
PAYER_END="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
PROVIDER_END="$(balance_of "$USDC_ADDR" "$ANVIL_PROVIDER")"
TREASURY_END="$(balance_of "$USDC_ADDR" "$ANVIL_TREASURY")"
SPLITTER_END="$(balance_of "$USDC_ADDR" "$SPLITTER_ADDR")"

node -e "
const ps=BigInt('${PAYER_START}'), pe=BigInt('${PAYER_END}');
const prs=BigInt('${PROVIDER_START}'), pre=BigInt('${PROVIDER_END}');
const ts=BigInt('${TREASURY_START}'), te=BigInt('${TREASURY_END}');
const se=BigInt('${SPLITTER_END}');
if (ps - pe !== 3000000n) throw new Error('payer delta mismatch: ' + (ps-pe));
if (pre - prs !== 2955000n) throw new Error('provider delta mismatch: ' + (pre-prs));
if (te - ts !== 45000n) throw new Error('treasury delta mismatch: ' + (te-ts));
if (se !== 0n) throw new Error('splitter not zero: ' + se);
console.log('Final Anvil balances verified: payer=' + pe + ' (delta -3000000) provider=' + pre + ' (delta +2955000) treasury=' + te + ' (delta +45000) splitter=0');
"

# Verify zero password hashes or raw agp_live_ keys leaked in audit_events or service logs
HASH_LEAK="$(psql_exec -tA -c "SELECT COUNT(*) FROM audit_events WHERE metadata::text LIKE '%scrypt\$%'")"
test "$HASH_LEAK" -eq 0
KEY_LEAK_DB="$(psql_exec -tA -c "SELECT COUNT(*) FROM audit_events WHERE metadata::text LIKE '%agp_live_%'")"
test "$KEY_LEAK_DB" -eq 0

for secret in "$ANVIL_RELAYER_PK" "$ANVIL_PAYER_PK"; do
    if grep -q "$secret" "$LOG_DIR"/*.log; then
        echo "ERROR: private key leaked in service logs!" >&2
        exit 1
    fi
done

if [[ -f "$KEY_CAPTURE_FILE" ]]; then
    while IFS= read -r raw_key; do
        [[ -z "$raw_key" ]] && continue
        if grep -q "$raw_key" "$LOG_DIR"/*.log; then
            echo "ERROR: raw policy key leaked in service logs!" >&2
            exit 1
        fi
        k_db="$(psql_exec -tA -c "SELECT COUNT(*) FROM audit_events WHERE metadata::text LIKE '%${raw_key}%'")"
        test "$k_db" -eq 0
    done < "$KEY_CAPTURE_FILE"
fi

# Verify mandatory audit events exist
for ev in account_registered login_succeeded login_failed payout_wallet_update_denied payout_wallet_updated route_created policy_created policy_frozen policy_unfrozen policy_key_rotated firewall_blocked; do
    cnt="$(psql_exec -tA -c "SELECT COUNT(*) FROM audit_events WHERE event_type = '${ev}'")"
    test "$cnt" -ge 1 || { echo "ERROR: missing audit event ${ev}" >&2; exit 1; }
done

echo "=== E2E Phase 4 PASSED (7/7 scenarios + exact Anvil balances + zero secret leaks) ==="

