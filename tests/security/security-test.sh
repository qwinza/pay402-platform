#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

MOCK_PID=""
PROXY_PID=""
STRICT_PROXY_PID=""
SETTLER_PID=""
DASHBOARD_PID=""
LOG_DIR="$(mktemp -d)"

cleanup() {
    local status=$?
    for pid in "$DASHBOARD_PID" "$SETTLER_PID" "$STRICT_PROXY_PID" "$PROXY_PID" "$MOCK_PID"; do
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    if [[ $status -ne 0 ]]; then
        echo "=== SECURITY TEST FAILED — dumping service logs ===" >&2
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

# Public Foundry Anvil local dev accounts (LOCAL TESTNET ONLY).
ANVIL_TREASURY="0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
ANVIL_RELAYER_PK="0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"
ANVIL_PAYER_PK="0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
ANVIL_PAYER_ADDR="0x90F79bf6EB2c4f870365E785982E1f101E93b906"
ANVIL_PROVIDER="0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65"

export SEC_REPLAY_POLICY_KEY="agp_live_sec_replay_0001"
export SEC_TOCTOU_POLICY_KEY="agp_live_sec_toctou_0002"
export SEC_MISC_POLICY_KEY="agp_live_sec_misc_0003"

REPLAY_HASH="$(sha256_hex "$SEC_REPLAY_POLICY_KEY")"
TOCTOU_HASH="$(sha256_hex "$SEC_TOCTOU_POLICY_KEY")"
MISC_HASH="$(sha256_hex "$SEC_MISC_POLICY_KEY")"

MOCK_ADDR="127.0.0.1:19095"
PROXY_HOST="127.0.0.1"
PROXY_PORT="18085"
PROXY_ADDR="${PROXY_HOST}:${PROXY_PORT}"
STRICT_PROXY_ADDR="127.0.0.1:18086"
DASHBOARD_PORT="13005"
DASHBOARD_URL="http://127.0.0.1:${DASHBOARD_PORT}"
HEADER_TIMEOUT_SECS="3"
UTC_DATE="$(date -u +%Y-%m-%d)"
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

echo "=== [3/7] Resetting Redis & seeding Phase 5 security routes/policies ==="
redis_exec FLUSHDB >/dev/null

psql_exec <<SQL
DELETE FROM settlement_events;
DELETE FROM payment_ledger;
DELETE FROM audit_events WHERE account_id IN (SELECT id FROM accounts WHERE email LIKE 'sec%@pay402.local')
    OR metadata->>'email' LIKE 'sec%@pay402.local';
DELETE FROM sessions WHERE account_id IN (SELECT id FROM accounts WHERE email LIKE 'sec%@pay402.local');
DELETE FROM agent_policies WHERE name LIKE 'sec-%';
DELETE FROM paid_routes WHERE slug LIKE 'sec-%' OR slug LIKE 'ssrf-bad-%';
DELETE FROM accounts WHERE email LIKE 'sec%@pay402.local';

INSERT INTO accounts (email, payout_wallet)
VALUES ('sec-provider@pay402.local', '${ANVIL_PROVIDER}');

-- Main test routes
INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-rest-paid', 'rest', 'http://${MOCK_ADDR}/api/data', 'POST', '/*', NULL, 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-mcp-paid', 'mcp', 'http://${MOCK_ADDR}/mcp', 'POST', NULL, 'weather_lookup', 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-redirect-mcp', 'mcp', 'http://${MOCK_ADDR}/redirect-ssrf', 'POST', NULL, 'weather_lookup', 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-redirect-rest', 'rest', 'http://${MOCK_ADDR}/redirect-ssrf', 'POST', '/*', NULL, 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-slow', 'rest', 'http://${MOCK_ADDR}/slow', 'POST', '/*', NULL, 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

-- Strict SSRF probe routes (invoked against proxy with PAY402_ALLOW_LOCAL_UPSTREAM=false)
INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-ssrf-loopback', 'mcp', 'http://127.0.0.1:19095/mcp', 'POST', NULL, 'weather_lookup', 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-ssrf-imds', 'mcp', 'http://169.254.169.254/latest/meta-data/', 'POST', NULL, 'weather_lookup', 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-ssrf-mapped-imds', 'mcp', 'http://[::ffff:169.254.169.254]/latest/meta-data/', 'POST', NULL, 'weather_lookup', 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-ssrf-decimal', 'mcp', 'http://2130706433/mcp', 'POST', NULL, 'weather_lookup', 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO paid_routes (account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name, price_micro_usdc, platform_fee_bps, network, is_active)
SELECT id, 'sec-ssrf-hex', 'mcp', 'http://0x7f000001/mcp', 'POST', NULL, 'weather_lookup', 1000000, 150, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sec-provider@pay402.local';

-- Policies
INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'sec-replay-policy', '${ANVIL_PAYER_ADDR}', '${REPLAY_HASH}', 2000000, 100000000, 500, 500, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'sec-toctou-policy', '${ANVIL_PAYER_ADDR}', '${TOCTOU_HASH}', 2000000, 5000000, 500, 500, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'sec-provider@pay402.local';

INSERT INTO agent_policies (account_id, name, agent_wallet, policy_api_key_hash, max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s, allowed_route_slugs, is_frozen)
SELECT id, 'sec-misc-policy', '${ANVIL_PAYER_ADDR}', '${MISC_HASH}', 2000000, 50000000, 500, 500, ARRAY[]::TEXT[], FALSE
FROM accounts WHERE email = 'sec-provider@pay402.local';
SQL

TOCTOU_POLICY_ID="$(psql_exec -tA -c "SELECT id FROM agent_policies WHERE name = 'sec-toctou-policy'")"
MISC_POLICY_ID="$(psql_exec -tA -c "SELECT id FROM agent_policies WHERE name = 'sec-misc-policy'")"

echo "=== [4/7] Building Rust binaries & Next.js Dashboard (before Anvil time sync) ==="
cargo build --bin mock-upstream --bin pay402-proxy --bin pay402-settler
(cd apps/dashboard && npm run build)

echo "=== [5/7] Launching services (proxies & dashboard isolated without RELAYER_PRIVATE_KEY) ==="
MOCK_UPSTREAM_BIND_ADDR="$MOCK_ADDR" MOCK_SLOW_DELAY_MS=4500 RUST_LOG=info \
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
    UPSTREAM_TIMEOUT_SECS=2 \
    PROXY_HEADER_READ_TIMEOUT_SECS="$HEADER_TIMEOUT_SECS" \
    RUST_LOG=info \
    ./target/debug/pay402-proxy >"$LOG_DIR/proxy.log" 2>&1 &
PROXY_PID=$!

env -u RELAYER_PRIVATE_KEY \
    PROXY_BIND_ADDR="$STRICT_PROXY_ADDR" \
    DATABASE_URL="$DATABASE_URL" \
    REDIS_URL="$REDIS_URL" \
    RPC_URL="$RPC_URL" \
    CHAIN_ID="$CHAIN_ID" \
    PAY402_NETWORK="$PAY402_NETWORK" \
    USDC_CONTRACT_ADDRESS="$USDC_ADDR" \
    SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR" \
    USDC_EIP712_NAME="USD Coin" \
    USDC_EIP712_VERSION="2" \
    PAY402_ALLOW_LOCAL_UPSTREAM=false \
    UPSTREAM_TIMEOUT_SECS=2 \
    RUST_LOG=info \
    ./target/debug/pay402-proxy >"$LOG_DIR/strict-proxy.log" 2>&1 &
STRICT_PROXY_PID=$!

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
        PAY402_ALLOW_LOCAL_UPSTREAM=false \
        PAY402_COOKIE_SECURE=false \
        PAY402_AUTH_LOGIN_MAX_PER_MIN=50 \
        npx next start -H 127.0.0.1 -p "$DASHBOARD_PORT"
) >"$LOG_DIR/dashboard.log" 2>&1 &
DASHBOARD_PID=$!

wait_http "http://${MOCK_ADDR}/healthz" "mock-upstream"
wait_http "http://${PROXY_ADDR}/healthz" "pay402-proxy"
wait_http "http://${STRICT_PROXY_ADDR}/healthz" "strict pay402-proxy"
wait_http "${DASHBOARD_URL}/api/healthz" "pay402-dashboard"

echo "=== [6/7] Running Adversarial Security Suite (SEC-01 through SEC-06) ==="
SEC_PROXY_URL="http://${PROXY_ADDR}" \
SEC_PROXY_HOST="$PROXY_HOST" \
SEC_PROXY_PORT="$PROXY_PORT" \
SEC_HEADER_TIMEOUT_SECS="$HEADER_TIMEOUT_SECS" \
SEC_STRICT_PROXY_URL="http://${STRICT_PROXY_ADDR}" \
SEC_DASHBOARD_URL="$DASHBOARD_URL" \
SEC_PAYER_PK="$ANVIL_PAYER_PK" \
SEC_PAYER_ADDR="$ANVIL_PAYER_ADDR" \
SEC_PROVIDER_ADDR="$ANVIL_PROVIDER" \
SEC_TREASURY_ADDR="$ANVIL_TREASURY" \
SEC_TOCTOU_POLICY_ID="$TOCTOU_POLICY_ID" \
SEC_MISC_POLICY_ID="$MISC_POLICY_ID" \
SEC_UTC_DATE="$UTC_DATE" \
"$PYTHON_BIN" tests/security/run_security_suite.py

echo "=== [7/7] Checking zero secret leakage in service logs ==="
for secret in "$ANVIL_RELAYER_PK" "$ANVIL_PAYER_PK" "$SEC_REPLAY_POLICY_KEY" "$SEC_TOCTOU_POLICY_KEY" "$SEC_MISC_POLICY_KEY"; do
    if grep -q "$secret" "$LOG_DIR"/*.log; then
        echo "ERROR: secret leaked in service logs!" >&2
        exit 1
    fi
done

echo "=== SECURITY SUITE PASSED (SEC-01 through SEC-06, zero secret leaks) ==="

