#!/usr/bin/env bash
set -euo pipefail

export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

SEPOLIA_ENV_FILE="${SEPOLIA_ENV_FILE:-.env.sepolia}"
BASE_SEPOLIA_CHAIN_ID=84532
BASE_SEPOLIA_USDC="0x036CbD53842c5426634e7929541eC2318f3dCF7e"
MIN_RELAYER_ETH_WEI=50000000000000        # 0.00005 ETH
CANARY_SETTLER_MIN_ETH_BALANCE_WEI=10000000000000  # 0.00001 ETH
MIN_PAYER_USDC_MICRO=1000000              # 1.00 USDC (6 decimals)
CANARY_AMOUNT_MICRO=100000                # $0.10 USDC
CANARY_FEE_BPS=150                        # 1.50%
EXPECTED_PAYER_DELTA=100000
EXPECTED_PROVIDER_DELTA=98500
EXPECTED_TREASURY_DELTA=1500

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
        echo "=== BASE SEPOLIA CANARY FAILED — dumping redacted service log tails ===" >&2
        for f in "$LOG_DIR"/*.log; do
            [[ -f "$f" ]] || continue
            echo "--- $f ---" >&2
            tail -n 60 "$f" | sed -E 's/0x[0-9a-fA-F]{64}/[REDACTED_HEX64]/g' >&2 || true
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

echo "=== [1/6] Loading ${SEPOLIA_ENV_FILE} (zero secret echo) ==="
if [[ ! -f "$SEPOLIA_ENV_FILE" ]]; then
    echo "ERROR: ${SEPOLIA_ENV_FILE} not found. Generate throwaway testnet wallets first." >&2
    exit 1
fi

set -a
# shellcheck disable=SC1090
source "$SEPOLIA_ENV_FILE"
set +a

for req in \
    RPC_URL CHAIN_ID PAY402_NETWORK USDC_CONTRACT_ADDRESS \
    RELAYER_ADDRESS RELAYER_PRIVATE_KEY DEPLOYER_PRIVATE_KEY \
    PAYER_ADDRESS PAYER_PRIVATE_KEY OWNER_ADDRESS TREASURY_ADDRESS PROVIDER_ADDRESS; do
    if [[ -z "${!req:-}" ]]; then
        echo "ERROR: Required variable ${req} is missing or empty in ${SEPOLIA_ENV_FILE}." >&2
        exit 1
    fi
done

if [[ "$CHAIN_ID" != "$BASE_SEPOLIA_CHAIN_ID" ]]; then
    echo "ERROR: CHAIN_ID must be ${BASE_SEPOLIA_CHAIN_ID}, got ${CHAIN_ID}." >&2
    exit 1
fi

export DATABASE_URL="${DATABASE_URL:-postgres://pay402:pay402_dev_password@127.0.0.1:5432/pay402_dev}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
export USDC_EIP712_NAME="${USDC_EIP712_NAME:-USDC}"
export USDC_EIP712_VERSION="${USDC_EIP712_VERSION:-2}"

echo "=== [2/6] Pre-flight chain & faucet balance checks on ${RPC_URL} ==="
python3 - "$RPC_URL" "$USDC_CONTRACT_ADDRESS" "$RELAYER_ADDRESS" "$PAYER_ADDRESS" "$MIN_RELAYER_ETH_WEI" "$MIN_PAYER_USDC_MICRO" "$BASE_SEPOLIA_CHAIN_ID" <<'PYEOF'
import json
import sys
import urllib.request

rpc_url, usdc, relayer, payer, min_eth_s, min_usdc_s, exp_chain_s = sys.argv[1:]
min_eth = int(min_eth_s)
min_usdc = int(min_usdc_s)
exp_chain = int(exp_chain_s)

def rpc(method: str, params: list) -> str:
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode("utf-8")
    req = urllib.request.Request(
        rpc_url,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "pay402-canary/1.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if "error" in data and data["error"]:
        raise RuntimeError(f"RPC error for {method}: {data['error']}")
    return data["result"]

def format_fixed(value: int, decimals: int) -> str:
    scale = 10 ** decimals
    whole = value // scale
    frac = str(value % scale).rjust(decimals, "0").rstrip("0") or "0"
    return f"{whole}.{frac}"

chain_id = int(rpc("eth_chainId", []), 16)
if chain_id != exp_chain:
    print(f"ERROR: RPC returned chainId={chain_id}, expected {exp_chain} (Base Sepolia).", file=sys.stderr)
    sys.exit(1)

eth_bal = int(rpc("eth_getBalance", [relayer, "latest"]), 16)
bal_data = "0x70a08231" + payer.lower().removeprefix("0x").rjust(64, "0")
usdc_bal = int(rpc("eth_call", [{"to": usdc, "data": bal_data}, "latest"]), 16)

print(f"chainId              : {chain_id} (Base Sepolia OK)")
print(f"RELAYER_DEPLOYER     : {relayer}")
print(f"  ETH balance        : {format_fixed(eth_bal, 18)} ETH ({eth_bal} wei) [min: {format_fixed(min_eth, 18)} ETH]")
print(f"PAYER (AI Agent)     : {payer}")
print(f"  USDC balance       : {format_fixed(usdc_bal, 6)} USDC ({usdc_bal} micro-USDC) [min: {format_fixed(min_usdc, 6)} USDC]")

missing = []
if eth_bal < min_eth:
    missing.append(
        f"  - Fund RELAYER_DEPLOYER ({relayer}) with at least {format_fixed(min_eth, 18)} Base Sepolia ETH "
        f"(e.g. Coinbase CDP / Alchemy / QuickNode Base Sepolia faucet)."
    )
if usdc_bal < min_usdc:
    missing.append(
        f"  - Fund PAYER ({payer}) with at least {format_fixed(min_usdc, 6)} Base Sepolia Circle USDC "
        f"(https://faucet.circle.com/ -> select Base Sepolia)."
    )

if missing:
    print("\nERROR: Pre-flight faucet check failed — refusing to broadcast any transaction:", file=sys.stderr)
    for line in missing:
        print(line, file=sys.stderr)
    sys.exit(1)
PYEOF

echo "=== [3/6] Ensuring PaymentSplitter is deployed on Base Sepolia ==="
if [[ -z "${SPLITTER_CONTRACT_ADDRESS:-}" ]]; then
    echo "SPLITTER_CONTRACT_ADDRESS is empty — running make contracts-deploy-sepolia (dry-run -> broadcast)..."
    DEPLOY_OUT="$(SEPOLIA_ENV_FILE="$SEPOLIA_ENV_FILE" SEPOLIA_BROADCAST=1 make contracts-deploy-sepolia 2>&1)"
    echo "$DEPLOY_OUT"
    SPLITTER_ADDR="$(echo "$DEPLOY_OUT" | awk '/PaymentSplitter:/ {print $NF}' | tail -n 1)"
    if [[ ! "$SPLITTER_ADDR" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
        echo "ERROR: Could not parse valid PaymentSplitter address from deploy output." >&2
        exit 1
    fi
    SPLITTER_CONTRACT_ADDRESS="$SPLITTER_ADDR"
    export SPLITTER_CONTRACT_ADDRESS

    # Persist SPLITTER_CONTRACT_ADDRESS into .env.sepolia preserving mode 0600 (never echo contents).
    python3 - "$SEPOLIA_ENV_FILE" "$SPLITTER_CONTRACT_ADDRESS" <<'PYEOF'
import os
import stat
import sys

env_path, splitter_addr = sys.argv[1], sys.argv[2]
with open(env_path, "r", encoding="utf-8") as fh:
    lines = fh.readlines()

updated = False
out_lines = []
for line in lines:
    if line.startswith("SPLITTER_CONTRACT_ADDRESS="):
        out_lines.append(f"SPLITTER_CONTRACT_ADDRESS={splitter_addr}\n")
        updated = True
    else:
        out_lines.append(line)
if not updated:
    out_lines.append(f"SPLITTER_CONTRACT_ADDRESS={splitter_addr}\n")

tmp_path = env_path + ".tmp"
fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.writelines(out_lines)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, env_path)
    os.chmod(env_path, 0o600)
finally:
    if os.path.exists(tmp_path):
        os.unlink(tmp_path)

mode = stat.S_IMODE(os.stat(env_path).st_mode)
print(f"Saved SPLITTER_CONTRACT_ADDRESS={splitter_addr} to {env_path} (mode {oct(mode)})")
PYEOF

    # Verify deployed contract state via eth_call (USDC, treasury, owner, authorizedRelayers, MAX_FEE_BPS).
    "${ROOT_DIR}/packages/sdk-python/.venv/bin/python3" - "$RPC_URL" "$SPLITTER_CONTRACT_ADDRESS" "$USDC_CONTRACT_ADDRESS" "$TREASURY_ADDRESS" "$OWNER_ADDRESS" "$RELAYER_ADDRESS" <<'PYEOF'
import json
import sys
import urllib.request

from eth_utils import keccak

rpc_url, splitter, exp_usdc, exp_treasury, exp_owner, exp_relayer = sys.argv[1:]

def eth_call(to: str, data: str) -> str:
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": [{"to": to, "data": data}, "latest"]}).encode("utf-8")
    req = urllib.request.Request(
        rpc_url,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "pay402-canary/1.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        res = json.loads(resp.read().decode("utf-8"))
    if "error" in res and res["error"]:
        raise RuntimeError(f"eth_call failed: {res['error']}")
    return res["result"]

def decode_addr(hex_word: str) -> str:
    return "0x" + hex_word.removeprefix("0x")[-40:].lower()

sel = lambda sig: "0x" + keccak(sig.encode()).hex()[:8]

usdc_read = decode_addr(eth_call(splitter, sel("USDC()")))
treasury_read = decode_addr(eth_call(splitter, sel("treasury()")))
owner_read = decode_addr(eth_call(splitter, sel("owner()")))
max_fee_bps = int(eth_call(splitter, sel("MAX_FEE_BPS()")), 16)
relayer_arg = exp_relayer.lower().removeprefix("0x").rjust(64, "0")
relayer_ok = int(eth_call(splitter, sel("authorizedRelayers(address)") + relayer_arg), 16) == 1

assert usdc_read == exp_usdc.lower(), f"USDC mismatch: {usdc_read} != {exp_usdc.lower()}"
assert treasury_read == exp_treasury.lower(), f"treasury mismatch: {treasury_read} != {exp_treasury.lower()}"
assert owner_read == exp_owner.lower(), f"owner mismatch: {owner_read} != {exp_owner.lower()}"
assert relayer_ok, f"relayer {exp_relayer} is not authorized"
assert max_fee_bps == 500, f"MAX_FEE_BPS mismatch: {max_fee_bps} != 500"
print(f"On-chain PaymentSplitter verified: USDC={usdc_read} treasury={treasury_read} owner={owner_read} relayer_auth=true MAX_FEE_BPS={max_fee_bps}")
PYEOF
else
    echo "Using existing SPLITTER_CONTRACT_ADDRESS=${SPLITTER_CONTRACT_ADDRESS}"
    python3 - "$RPC_URL" "$SPLITTER_CONTRACT_ADDRESS" <<'PYEOF'
import json
import sys
import urllib.request

rpc_url, splitter = sys.argv[1], sys.argv[2]
payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_getCode", "params": [splitter, "latest"]}).encode("utf-8")
req = urllib.request.Request(
    rpc_url,
    data=payload,
    headers={"Content-Type": "application/json", "User-Agent": "pay402-canary/1.0"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=20) as resp:
    data = json.loads(resp.read().decode("utf-8"))
code = data.get("result", "0x")
if not code or code == "0x":
    print(f"ERROR: No contract bytecode found at SPLITTER_CONTRACT_ADDRESS={splitter}.", file=sys.stderr)
    sys.exit(1)
print(f"Confirmed contract bytecode at {splitter} ({(len(code) - 2) // 2} bytes).")
PYEOF
fi

PYTHON_BIN="$ROOT_DIR/packages/sdk-python/.venv/bin/python3"
if [[ ! -x "$PYTHON_BIN" ]]; then
    echo "ERROR: Python SDK venv not found at ${PYTHON_BIN}. Run 'make sdk-python-test' first." >&2
    exit 1
fi

echo "=== [4/6] Starting local Postgres/Redis, seeding canary route & policy, building binaries ==="
docker compose -f infra/docker-compose.yml up -d --wait postgres redis
make migrate
redis_exec FLUSHDB >/dev/null

CANARY_POLICY_KEY="pk_sepolia_canary_$(openssl rand -hex 12)"
CANARY_POLICY_HASH="$(printf '%s' "$CANARY_POLICY_KEY" | shasum -a 256 | awk '{print $1}')"
MOCK_ADDR="127.0.0.1:19098"
PROXY_ADDR="127.0.0.1:18089"

psql_exec <<SQL
DELETE FROM settlement_events WHERE ledger_id IN (SELECT id FROM payment_ledger WHERE route_id IN (SELECT id FROM paid_routes WHERE slug = 'sepolia-canary-paid'));
DELETE FROM payment_ledger WHERE route_id IN (SELECT id FROM paid_routes WHERE slug = 'sepolia-canary-paid');
DELETE FROM audit_events WHERE account_id IN (SELECT id FROM accounts WHERE email = 'sepolia-canary@pay402.local');
DELETE FROM agent_policies WHERE name = 'sepolia-canary-policy';
DELETE FROM paid_routes WHERE slug = 'sepolia-canary-paid';
DELETE FROM accounts WHERE email = 'sepolia-canary@pay402.local';

INSERT INTO accounts (email, payout_wallet)
VALUES ('sepolia-canary@pay402.local', '${PROVIDER_ADDRESS}');

INSERT INTO paid_routes (
    account_id, slug, protocol, upstream_url, http_method, path_pattern, mcp_tool_name,
    price_micro_usdc, platform_fee_bps, network, is_active
)
SELECT id, 'sepolia-canary-paid', 'rest', 'http://${MOCK_ADDR}/api/data', 'POST', '/*', NULL,
       ${CANARY_AMOUNT_MICRO}, ${CANARY_FEE_BPS}, '${PAY402_NETWORK}', TRUE
FROM accounts WHERE email = 'sepolia-canary@pay402.local';

INSERT INTO agent_policies (
    account_id, name, agent_wallet, policy_api_key_hash,
    max_per_call_micro, daily_limit_micro, max_rpm, loop_threshold_10s,
    allowed_route_slugs, is_frozen
)
SELECT id, 'sepolia-canary-policy', '${PAYER_ADDRESS}', '${CANARY_POLICY_HASH}',
       500000, 1000000, 30, 5, ARRAY['sepolia-canary-paid']::TEXT[], FALSE
FROM accounts WHERE email = 'sepolia-canary@pay402.local';
SQL

cargo build --bin mock-upstream --bin pay402-proxy --bin pay402-settler

echo "=== [5/6] Launching isolated services & executing \$0.10 Base Sepolia canary ==="
MOCK_UPSTREAM_BIND_ADDR="$MOCK_ADDR" RUST_LOG=info \
    ./target/debug/mock-upstream >"$LOG_DIR/mock-upstream.log" 2>&1 &
MOCK_PID=$!

# STRICT PROCESS ISOLATION: proxy MUST NOT receive any private key.
env -u RELAYER_PRIVATE_KEY \
    -u DEPLOYER_PRIVATE_KEY \
    -u PAYER_PRIVATE_KEY \
    -u OWNER_PRIVATE_KEY \
    -u TREASURY_PRIVATE_KEY \
    -u PROVIDER_PRIVATE_KEY \
    PROXY_BIND_ADDR="$PROXY_ADDR" \
    DATABASE_URL="$DATABASE_URL" \
    REDIS_URL="$REDIS_URL" \
    RPC_URL="$RPC_URL" \
    CHAIN_ID="$CHAIN_ID" \
    PAY402_NETWORK="$PAY402_NETWORK" \
    USDC_CONTRACT_ADDRESS="$USDC_CONTRACT_ADDRESS" \
    SPLITTER_CONTRACT_ADDRESS="$SPLITTER_CONTRACT_ADDRESS" \
    USDC_EIP712_NAME="$USDC_EIP712_NAME" \
    USDC_EIP712_VERSION="$USDC_EIP712_VERSION" \
    PAY402_ALLOW_LOCAL_UPSTREAM=true \
    PAY402_REQUIRE_AGENT_POLICY=true \
    PAY402_BETA_MAX_PER_TX_MICRO_USDC="${PAY402_BETA_MAX_PER_TX_MICRO_USDC:-10000000}" \
    PAY402_BETA_GLOBAL_DAILY_CAP_MICRO_USDC="${PAY402_BETA_GLOBAL_DAILY_CAP_MICRO_USDC:-500000000}" \
    UPSTREAM_TIMEOUT_SECS=15 \
    RUST_LOG=info \
    ./target/debug/pay402-proxy >"$LOG_DIR/proxy.log" 2>&1 &
PROXY_PID=$!

# Settler runs with testnet relayer key only (isolated from proxy).
PAY402_ENV=development \
SETTLER_SIGNER_MODE=local_dev \
DATABASE_URL="$DATABASE_URL" \
REDIS_URL="$REDIS_URL" \
RPC_URL="$RPC_URL" \
CHAIN_ID="$CHAIN_ID" \
SPLITTER_CONTRACT_ADDRESS="$SPLITTER_CONTRACT_ADDRESS" \
RELAYER_PRIVATE_KEY="$RELAYER_PRIVATE_KEY" \
SETTLER_MIN_ETH_BALANCE_WEI="${CANARY_SETTLER_MIN_ETH_BALANCE_WEI}" \
SETTLER_BETA_MAX_PER_TX_MICRO_USDC="${SETTLER_BETA_MAX_PER_TX_MICRO_USDC:-10000000}" \
MAX_GAS_PRICE_GWEI="${MAX_GAS_PRICE_GWEI:-50}" \
MAX_SETTLE_RETRIES="${MAX_SETTLE_RETRIES:-5}" \
RETRY_BASE_DELAY_MS="${RETRY_BASE_DELAY_MS:-1000}" \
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

get_usdc_balances() {
    python3 - "$RPC_URL" "$USDC_CONTRACT_ADDRESS" "$PAYER_ADDRESS" "$PROVIDER_ADDRESS" "$TREASURY_ADDRESS" "$SPLITTER_CONTRACT_ADDRESS" <<'PYEOF'
import json
import sys
import urllib.request

rpc_url, usdc, payer, provider, treasury, splitter = sys.argv[1:]

def bal(addr: str) -> int:
    data = "0x70a08231" + addr.lower().removeprefix("0x").rjust(64, "0")
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": [{"to": usdc, "data": data}, "latest"]}).encode("utf-8")
    req = urllib.request.Request(
        rpc_url,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "pay402-canary/1.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        res = json.loads(resp.read().decode("utf-8"))
    if "error" in res and res["error"]:
        raise RuntimeError(f"balanceOf RPC error: {res['error']}")
    return int(res["result"], 16)

print(json.dumps({
    "payer": str(bal(payer)),
    "provider": str(bal(provider)),
    "treasury": str(bal(treasury)),
    "splitter": str(bal(splitter)),
}))
PYEOF
}

START_BAL_JSON="$(get_usdc_balances)"
echo "Pre-tx Base Sepolia USDC balances (micro-USDC): ${START_BAL_JSON}"

LEDGER_ID="$(
    CANARY_PROXY_URL="http://${PROXY_ADDR}" \
    CANARY_USDC="$USDC_CONTRACT_ADDRESS" \
    CANARY_PAYER_PK="$PAYER_PRIVATE_KEY" \
    CANARY_POLICY_KEY="$CANARY_POLICY_KEY" \
    "$PYTHON_BIN" - <<'PYEOF'
import asyncio
import os
import sys
from pathlib import Path

sdk_src = Path("packages/sdk-python/src").resolve()
if str(sdk_src) not in sys.path:
    sys.path.insert(0, str(sdk_src))

from pay402_agent import LocalWalletFirewall, Pay402AgentClient

async def main() -> None:
    fw = LocalWalletFirewall(
        max_per_call_micro=500_000,
        session_budget_micro=1_000_000,
        allowed_domains=["127.0.0.1"],
        allowed_networks=["base-sepolia"],
        allowed_assets=[os.environ["CANARY_USDC"]],
        local_loop_threshold_10s=5,
    )
    async with Pay402AgentClient(
        private_key=os.environ["CANARY_PAYER_PK"],
        policy_key=os.environ["CANARY_POLICY_KEY"],
        firewall=fw,
    ) as client:
        resp = await client.post_json(
            f"{os.environ['CANARY_PROXY_URL']}/p/sepolia-canary-paid",
            {"canary": "base-sepolia", "amount_micro_usdc": 100000},
        )
        assert resp.status_code == 200, f"expected 200, got {resp.status_code}: {resp.text}"
        assert resp.payment_response is not None and resp.payment_response.ledger_id, "missing payment_response.ledger_id"
        print(resp.payment_response.ledger_id)

asyncio.run(main())
PYEOF
)"
echo "Canary request succeeded (HTTP 200), ledger_id=${LEDGER_ID}. Waiting for Base Sepolia settlement..."

echo "=== [6/6] Confirming on-chain receipt & exact USDC balance deltas ==="
TX_HASH=""
for ((i = 1; i <= 120; i++)); do
    ROW="$(psql_exec -tA -c "SELECT latest_status || '|' || COALESCE(tx_hash, '') FROM v_payment_ledger_latest WHERE id = '${LEDGER_ID}'")"
    STATUS="${ROW%%|*}"
    TX_HASH="${ROW#*|}"
    if [[ "$STATUS" == "settled" && -n "$TX_HASH" ]]; then
        break
    fi
    if [[ "$STATUS" == "manual_review" ]]; then
        echo "ERROR: Settlement for ledger_id=${LEDGER_ID} entered manual_review!" >&2
        exit 1
    fi
    sleep 1
done

if [[ -z "$TX_HASH" ]]; then
    echo "ERROR: Timed out waiting for Base Sepolia settlement of ledger_id=${LEDGER_ID}." >&2
    exit 1
fi

python3 - "$RPC_URL" "$USDC_CONTRACT_ADDRESS" "$PAYER_ADDRESS" "$PROVIDER_ADDRESS" "$TREASURY_ADDRESS" "$SPLITTER_CONTRACT_ADDRESS" \
    "$TX_HASH" "$START_BAL_JSON" "$EXPECTED_PAYER_DELTA" "$EXPECTED_PROVIDER_DELTA" "$EXPECTED_TREASURY_DELTA" <<'PYEOF'
import json
import sys
import time
import urllib.request

(
    rpc_url, usdc, payer, provider, treasury, splitter,
    tx_hash, start_json, exp_payer_d_s, exp_prov_d_s, exp_treas_d_s,
) = sys.argv[1:]

start = {k: int(v) for k, v in json.loads(start_json).items()}
exp_payer_d = int(exp_payer_d_s)
exp_prov_d = int(exp_prov_d_s)
exp_treas_d = int(exp_treas_d_s)

def rpc(method: str, params: list):
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode("utf-8")
    req = urllib.request.Request(
        rpc_url,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "pay402-canary/1.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        res = json.loads(resp.read().decode("utf-8"))
    if "error" in res and res["error"]:
        raise RuntimeError(f"RPC error {method}: {res['error']}")
    return res["result"]

receipt = rpc("eth_getTransactionReceipt", [tx_hash])
if not receipt or receipt.get("status") != "0x1":
    raise AssertionError(f"Unexpected tx receipt status for {tx_hash}: {receipt}")

def bal(addr: str) -> int:
    data = "0x70a08231" + addr.lower().removeprefix("0x").rjust(64, "0")
    return int(rpc("eth_call", [{"to": usdc, "data": data}, "latest"]), 16)

# Tolerate brief public RPC read-replica lag (up to 15s).
last_err = None
for _ in range(15):
    end = {
        "payer": bal(payer),
        "provider": bal(provider),
        "treasury": bal(treasury),
        "splitter": bal(splitter),
    }
    p_delta = start["payer"] - end["payer"]
    pr_delta = end["provider"] - start["provider"]
    t_delta = end["treasury"] - start["treasury"]
    sp_end = end["splitter"]
    if p_delta == exp_payer_d and pr_delta == exp_prov_d and t_delta == exp_treas_d and sp_end == 0:
        print(f"On-chain receipt confirmed (status=0x1, block={int(receipt['blockNumber'], 16)})")
        print(f"Exact USDC deltas verified: payer=-{p_delta} provider=+{pr_delta} treasury=+{t_delta} splitter={sp_end}")
        last_err = None
        break
    last_err = (
        f"payer_delta={p_delta} (exp {exp_payer_d}), "
        f"provider_delta={pr_delta} (exp {exp_prov_d}), "
        f"treasury_delta={t_delta} (exp {exp_treas_d}), "
        f"splitter={sp_end} (exp 0)"
    )
    time.sleep(1)

if last_err is not None:
    raise AssertionError(f"Balance delta mismatch after settlement: {last_err}")
PYEOF

# Secret-leak audit on service logs
for secret in "$RELAYER_PRIVATE_KEY" "$PAYER_PRIVATE_KEY" "$CANARY_POLICY_KEY"; do
    if grep -qF "$secret" "$LOG_DIR"/*.log; then
        echo "ERROR: secret leaked in service logs!" >&2
        exit 1
    fi
done

echo ""
echo "=== BASE SEPOLIA CANARY PASSED (zero secret leaks) ==="
echo "PaymentSplitter : https://sepolia.basescan.org/address/${SPLITTER_CONTRACT_ADDRESS}"
echo "Canary Tx       : https://sepolia.basescan.org/tx/${TX_HASH}"
