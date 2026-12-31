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
        echo "=== E2E PHASE 3 FAILED — dumping service logs ===" >&2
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
    for ((i = 1; i <= 40; i++)); do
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

wait_settled() {
    local ledger_id="$1"
    for ((i = 1; i <= 80; i++)); do
        local st
        st="$(psql_exec -tA -c "SELECT latest_status FROM v_payment_ledger_latest WHERE id = '${ledger_id}'")"
        if [[ "$st" == "settled" ]]; then
            return 0
        fi
        if [[ "$st" == "manual_review" ]]; then
            echo "ERROR: ledger_id=${ledger_id} entered manual_review" >&2
            return 1
        fi
        sleep 0.25
    done
    echo "ERROR: timed out waiting for settled ledger_id=${ledger_id}" >&2
    return 1
}

sha256_hex() {
    printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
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
ANVIL_WRONG_PAYER_PK="0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba" # Account #5

export E2E_MAIN_POLICY_KEY="pk_p3_main_secret_0001"
export E2E_RACE_POLICY_KEY="pk_p3_race_secret_0002"
export E2E_LOOP_POLICY_KEY="pk_p3_loop_secret_0003"
export E2E_KILL_POLICY_KEY="pk_p3_kill_secret_0004"
export E2E_WHITELIST_POLICY_KEY="pk_p3_wl_secret_0005"

MAIN_HASH="$(sha256_hex "$E2E_MAIN_POLICY_KEY")"
RACE_HASH="$(sha256_hex "$E2E_RACE_POLICY_KEY")"
LOOP_HASH="$(sha256_hex "$E2E_LOOP_POLICY_KEY")"
KILL_HASH="$(sha256_hex "$E2E_KILL_POLICY_KEY")"
WL_HASH="$(sha256_hex "$E2E_WHITELIST_POLICY_KEY")"

MOCK_ADDR="127.0.0.1:19091"
PROXY_ADDR="127.0.0.1:18081"
UTC_DATE="$(date -u +%Y-%m-%d)"
PYTHON_BIN="$ROOT_DIR/packages/sdk-python/.venv/bin/python3"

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

echo "=== [3/7] Resetting dev Redis & seeding PostgreSQL routes + 5 policies ==="
redis_exec FLUSHDB >/dev/null

psql_exec <<SQL
DELETE FROM settlement_events;
DELETE FROM payment_ledger;
DELETE FROM audit_events WHERE account_id IN (SELECT id FROM accounts WHERE email = 'e2e-phase3@pay402.local');
DELETE FROM agent_policies WHERE name LIKE 'p3-%';
DELETE FROM paid_routes WHERE slug IN ('p3-rest-paid', 'p3-mcp-paid', 'p3-rest-500', 'p3-rest-forbidden');
DELETE FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO accounts (email, payout_wallet)
VALUES ('e2e-phase3@pay402.local', '${ANVIL_PROVIDER}');

INSERT INTO paid_routes (
    account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name,
    price_micro_usdc, platform_fee_bps, network, is_active
)
SELECT id, 'p3-rest-paid', 'rest', 'http://${MOCK_ADDR}/api/data', 'POST', '/*', NULL,
       1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO paid_routes (
    account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name,
    price_micro_usdc, platform_fee_bps, network, is_active
)
SELECT id, 'p3-mcp-paid', 'mcp', 'http://${MOCK_ADDR}/mcp', 'POST', NULL, 'weather_lookup',
       1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO paid_routes (
    account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name,
    price_micro_usdc, platform_fee_bps, network, is_active
)
SELECT id, 'p3-rest-500', 'rest', 'http://${MOCK_ADDR}/fail-500', 'POST', '/*', NULL,
       1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO paid_routes (
    account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name,
    price_micro_usdc, platform_fee_bps, network, is_active
)
SELECT id, 'p3-rest-forbidden', 'rest', 'http://${MOCK_ADDR}/api/data', 'POST', '/*', NULL,
       1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'p3-main-policy', '${ANVIL_PAYER_ADDR}', '${MAIN_HASH}', 2000000, 10000000, 60, 10, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'p3-race-policy', '${ANVIL_PAYER_ADDR}', '${RACE_HASH}', 2000000, 2000000, 60, 30, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'p3-loop-policy', '${ANVIL_PAYER_ADDR}', '${LOOP_HASH}', 2000000, 10000000, 60, 3, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'p3-kill-policy', '${ANVIL_PAYER_ADDR}', '${KILL_HASH}', 2000000, 10000000, 60, 10, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'p3-whitelist-policy', '${ANVIL_PAYER_ADDR}', '${WL_HASH}', 2000000, 10000000, 60, 10, ARRAY['p3-rest-paid']::TEXT[], FALSE
FROM accounts WHERE email = 'e2e-phase3@pay402.local';
SQL

MAIN_POLICY_ID="$(psql_exec -tA -c "SELECT id FROM agent_policies WHERE name = 'p3-main-policy'")"
RACE_POLICY_ID="$(psql_exec -tA -c "SELECT id FROM agent_policies WHERE name = 'p3-race-policy'")"
KILL_POLICY_ID="$(psql_exec -tA -c "SELECT id FROM agent_policies WHERE name = 'p3-kill-policy'")"

echo "=== [4/7] Building Rust services & TypeScript SDK ==="
cargo build --bin mock-upstream --bin pay402-proxy --bin pay402-settler
(cd packages/sdk-ts && npm run build)

if [[ ! -x "$PYTHON_BIN" ]]; then
    echo "ERROR: Python SDK venv not found at $PYTHON_BIN (run make sdk-python-test first)" >&2
    exit 1
fi

echo "=== [5/7] Launching services (proxy isolated without RELAYER_PRIVATE_KEY) ==="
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
    PAY402_REQUIRE_AGENT_POLICY=false \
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

sync_anvil_time() {
    local now_ts anvil_ts_hex anvil_ts
    now_ts="$(date +%s)"
    anvil_ts_hex="$(curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["latest",false]}' \
        | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.result.timestamp);')"
    anvil_ts=$((anvil_ts_hex))
    if (( now_ts > anvil_ts )); then
        curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
            -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"evm_setNextBlockTimestamp\",\"params\":[${now_ts}]}" >/dev/null
        curl -sf -X POST "$RPC_URL" -H 'Content-Type: application/json' \
            -d '{"jsonrpc":"2.0","id":3,"method":"evm_mine","params":[]}' >/dev/null
        echo "Synced Anvil block.timestamp from ${anvil_ts} to ${now_ts}"
    fi
}

echo "=== [6/7] Syncing Anvil timestamp & running all 8 E2E Phase 3 scenarios ==="
sync_anvil_time

export E2E_PROXY_URL="http://${PROXY_ADDR}"
export E2E_PAYER_PRIVATE_KEY="$ANVIL_PAYER_PK"
export E2E_WRONG_PAYER_PRIVATE_KEY="$ANVIL_WRONG_PAYER_PK"

PAYER_START="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
PROVIDER_START="$(balance_of "$USDC_ADDR" "$ANVIL_PROVIDER")"
TREASURY_START="$(balance_of "$USDC_ADDR" "$ANVIL_TREASURY")"
SPLITTER_START="$(balance_of "$USDC_ADDR" "$SPLITTER_ADDR")"
echo "Initial Anvil balances: payer=${PAYER_START} provider=${PROVIDER_START} treasury=${TREASURY_START} splitter=${SPLITTER_START}"

# Scenario 1: Python SDK REST + MCP
sync_anvil_time
S1_OUT="$("$PYTHON_BIN" tests/scripts/e2e_phase3_driver.py s1)"
for lid in $(echo "$S1_OUT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.rest_ledger_id, d.mcp_ledger_id);'); do
    wait_settled "$lid"
done
echo "[PASS] Scenario 1 (Python SDK REST + MCP): ${S1_OUT}"

# Scenario 2: TypeScript SDK REST + MCP
sync_anvil_time
S2_OUT="$(node tests/scripts/e2e_phase3_ts_driver.mjs s2)"
for lid in $(echo "$S2_OUT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.rest_ledger_id, d.mcp_ledger_id);'); do
    wait_settled "$lid"
done
echo "[PASS] Scenario 2 (TypeScript SDK REST + MCP): ${S2_OUT}"

# Scenario 3: Atomic Concurrency / TOCTOU Race Test (20 parallel -> exactly 2 OK, 18 blocked)
sync_anvil_time
S3_OUT="$("$PYTHON_BIN" tests/scripts/e2e_phase3_driver.py s3)"
for lid in $(echo "$S3_OUT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.ledger_ids.join(" "));'); do
    wait_settled "$lid"
done
RACE_DAILY="$(redis_exec GET "fw:daily:${RACE_POLICY_ID}:${UTC_DATE}")"
test "$RACE_DAILY" = "2000000"
echo "[PASS] Scenario 3 (Atomic 20-Way TOCTOU Race): ${S3_OUT} redis_daily=${RACE_DAILY}"

# Scenario 4: Loop Circuit Breaker
sync_anvil_time
S4_OUT="$("$PYTHON_BIN" tests/scripts/e2e_phase3_driver.py s4)"
for lid in $(echo "$S4_OUT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.ledger_ids.join(" "));'); do
    wait_settled "$lid"
done
echo "[PASS] Scenario 4 (Loop Circuit Breaker): ${S4_OUT}"

# Scenario 5: Instant Kill-Switch
redis_exec SET "fw:frozen:${KILL_POLICY_ID}" "1" >/dev/null
S5_OUT="$("$PYTHON_BIN" tests/scripts/e2e_phase3_driver.py s5)"
echo "[PASS] Scenario 5 (Instant Kill-Switch): ${S5_OUT}"

# Scenario 6: Upstream 500 Rollback + Nonce Stays Locked
PAYER_BEFORE_S6="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
MAIN_DAILY_BEFORE="$(redis_exec GET "fw:daily:${MAIN_POLICY_ID}:${UTC_DATE}")"
S6_OUT="$("$PYTHON_BIN" tests/scripts/e2e_phase3_driver.py s6)"
MAIN_DAILY_AFTER="$(redis_exec GET "fw:daily:${MAIN_POLICY_ID}:${UTC_DATE}")"
PAYER_AFTER_S6="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
test "$MAIN_DAILY_BEFORE" = "4000000"
test "$MAIN_DAILY_AFTER" = "4000000"
test "$PAYER_AFTER_S6" = "$PAYER_BEFORE_S6"
echo "[PASS] Scenario 6 (Upstream 500 Rollback + Nonce Locked): ${S6_OUT} redis_daily=${MAIN_DAILY_BEFORE}->${MAIN_DAILY_AFTER} payer_unchanged=${PAYER_AFTER_S6}"

# Scenario 7: Local Firewall Defense (Python + TypeScript)
S7_PY="$("$PYTHON_BIN" tests/scripts/e2e_phase3_driver.py s7)"
S7_TS="$(node tests/scripts/e2e_phase3_ts_driver.mjs s7)"
echo "[PASS] Scenario 7 (Local Firewall Defense): python=${S7_PY} ts=${S7_TS}"

# Scenario 8: Wallet Binding, Whitelist, Invalid Key & Audit Log
S8_OUT="$("$PYTHON_BIN" tests/scripts/e2e_phase3_driver.py s8)"
AUDIT_COUNT="$(psql_exec -tA -c "SELECT COUNT(*) FROM audit_events WHERE event_type = 'firewall_blocked'")"
BLOCKED_LEDGER_COUNT="$(psql_exec -tA -c "SELECT COUNT(*) FROM payment_ledger WHERE status = 'blocked_firewall'")"
test "$BLOCKED_LEDGER_COUNT" -ge 20
for reason in DAILY_LIMIT_EXCEEDED LOOP_DETECTED KILL_SWITCH_ACTIVE INVALID_POLICY_KEY WALLET_BINDING_MISMATCH ROUTE_NOT_WHITELISTED; do
    cnt="$(psql_exec -tA -c "SELECT COUNT(*) FROM audit_events WHERE event_type = 'firewall_blocked' AND metadata->>'reason' = '${reason}'")"
    test "$cnt" -ge 1
done
for reason in DAILY_LIMIT_EXCEEDED LOOP_DETECTED KILL_SWITCH_ACTIVE WALLET_BINDING_MISMATCH ROUTE_NOT_WHITELISTED; do
    lcnt="$(psql_exec -tA -c "SELECT COUNT(*) FROM payment_ledger WHERE status = 'blocked_firewall' AND block_reason = '${reason}'")"
    test "$lcnt" -ge 1
done
# Verify zero raw policy keys in audit_events
for secret in "$E2E_MAIN_POLICY_KEY" "$E2E_RACE_POLICY_KEY" "$E2E_LOOP_POLICY_KEY" "$E2E_KILL_POLICY_KEY" "$E2E_WHITELIST_POLICY_KEY" "pk_p3_definitely_invalid_key"; do
    leak="$(psql_exec -tA -c "SELECT COUNT(*) FROM audit_events WHERE metadata::text LIKE '%${secret}%'")"
    test "$leak" -eq 0
done
echo "[PASS] Scenario 8 (Binding/Whitelist/Audit): ${S8_OUT} audit_events=${AUDIT_COUNT} blocked_ledger=${BLOCKED_LEDGER_COUNT}"

# Verify exact final Anvil balances (9 settled calls * 1_000_000 = 9_000_000)
PAYER_END="$(balance_of "$USDC_ADDR" "$ANVIL_PAYER_ADDR")"
PROVIDER_END="$(balance_of "$USDC_ADDR" "$ANVIL_PROVIDER")"
TREASURY_END="$(balance_of "$USDC_ADDR" "$ANVIL_TREASURY")"
SPLITTER_END="$(balance_of "$USDC_ADDR" "$SPLITTER_ADDR")"
node -e "
const ps=BigInt('${PAYER_START}'), pe=BigInt('${PAYER_END}');
const prs=BigInt('${PROVIDER_START}'), pre=BigInt('${PROVIDER_END}');
const ts=BigInt('${TREASURY_START}'), te=BigInt('${TREASURY_END}');
const se=BigInt('${SPLITTER_END}');
if (ps - pe !== 9000000n) throw new Error('payer delta mismatch: ' + (ps-pe));
if (pre - prs !== 8865000n) throw new Error('provider delta mismatch: ' + (pre-prs));
if (te - ts !== 135000n) throw new Error('treasury delta mismatch: ' + (te-ts));
if (se !== 0n) throw new Error('splitter not zero: ' + se);
console.log('Final Anvil balances verified: payer=' + pe + ' (delta -9000000) provider=' + pre + ' (delta +8865000) treasury=' + te + ' (delta +135000) splitter=0');
"

echo "=== [7/7] Live Redis Lua unit tests & secret-leak log audit ==="
PAY402_REQUIRE_REDIS_TESTS=1 REDIS_URL="$REDIS_URL" \
    cargo test --package pay402-proxy firewall::tests::lua_scripts_enforce_all_guards_and_idempotent_rollback

for secret in "$ANVIL_RELAYER_PK" "$ANVIL_PAYER_PK" "$ANVIL_WRONG_PAYER_PK" \
              "$E2E_MAIN_POLICY_KEY" "$E2E_RACE_POLICY_KEY" "$E2E_LOOP_POLICY_KEY" \
              "$E2E_KILL_POLICY_KEY" "$E2E_WHITELIST_POLICY_KEY" "pk_p3_definitely_invalid_key"; do
    if grep -q "$secret" "$LOG_DIR/proxy.log" "$LOG_DIR/settler.log"; then
        echo "ERROR: secret leaked in service logs!" >&2
        exit 1
    fi
done

echo "=== E2E Phase 3 PASSED (8/8 scenarios + Redis Lua + zero secret leaks) ==="

