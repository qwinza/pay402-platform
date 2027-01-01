### 90-Second Walkthrough (`v0.1.0-beta.2`)

[![Watch the Pay402 90-Second Demo](https://img.youtube.com/vi/hZjN-c1hhZM/maxresdefault.jpg)](https://youtu.be/hZjN-c1hhZM)

> **[Watch the 90-second demo on YouTube](https://youtu.be/hZjN-c1hhZM)** — HTTP 402 → EIP-3009 trace, instant Kill-Switch enforcement, Base Sepolia settlement proof, and DevSecOps audit ledger.

# Pay402 Gateway & Agent Wallet Firewall

Pay402 is a payment-gating reverse proxy and spending firewall for HTTP `402 Payment Required` REST and MCP (JSON-RPC 2.0) APIs. Autonomous AI agents pay per request in Base USDC via signed EIP-3009 authorizations (`receiveWithAuthorization`) while strict client-side and server-side atomic firewalls bound every dollar spent.

Core design guarantees:
- **Zero floating-point money:** All amounts use integer micro-USDC (`1 USDC = 1_000_000`) across Rust (`MicroUsdc(u64)`), PostgreSQL (`BIGINT`), Solidity (`uint256`), Python (`int`), and TypeScript (`bigint`).
- **Strict key isolation:** `pay402-proxy` and `apps/dashboard` have zero access to `RELAYER_PRIVATE_KEY` or KMS signing keys; only the isolated `pay402-settler` worker signs on-chain transactions.
- **Fail-closed enforcement:** Redis outages, missing policies, malformed EIP-712 proofs, high-`s` malleable signatures, SSRF targets, and `local_dev` signer mode in production all reject requests.

---

## Architecture

`pay402-proxy` (public data plane) and `pay402-settler` (isolated settlement worker) run as separate OS processes/containers with distinct network boundaries and least-privilege PostgreSQL roles.

```mermaid
flowchart LR
    Agent["AI Agent\n(pay402_agent / @pay402-agent/sdk\n+ LocalWalletFirewall)"]
    Upstream["Upstream REST / MCP API"]
    Dashboard["Control Plane Dashboard\n(apps/dashboard, Next.js 15)\nDB role: pay402_dashboard"]

    subgraph DataPlane["Public Data Plane (NO private key / NO KMS access)"]
        Proxy["pay402-proxy (Axum, distroless UID 65532)\n- EIP-712 / EIP-3009 verifier (low-s)\n- DNS-level SSRF guard, no redirects\n- Atomic Redis Lua firewall\nDB role: pay402_proxy (INSERT-only ledger)"]
    end

    subgraph State["Shared State (Internal Network)"]
        Redis["Redis 7 (AOF)\n- fw:frozen / fw:daily / nonce / loop\n- stream:settlements"]
        Postgres["PostgreSQL 16\n- payment_ledger / settlement_events\n- audit_events (append-only)"]
    end

    subgraph IsolatedWorker["Isolated Settlement Worker (Private Network Only)"]
        Settler["pay402-settler (distroless UID 65532)\n- Sole signer (AWS KMS SigV4 / EIP-2 low-s)\n- Gas cap, beta cap, min ETH guard\nDB role: pay402_settler"]
    end

    subgraph BaseChain["Base Network (EIP-3009)"]
        Splitter["PaymentSplitter.sol\n(stateless, MAX_FEE_BPS = 500)"]
        USDC["Circle USDC\n(receiveWithAuthorization)"]
        Recipients["Provider 98.5% | Treasury 1.5%\nSplitter balance at rest: 0"]
    end

    Agent -->|"HTTP / MCP + X-PAYMENT\n+ X-AGENT-POLICY-KEY"| Proxy
    Proxy -->|"Stripped headers\n(SSRF-checked)"| Upstream
    Proxy <-->|"Lua check / reserve\nrollback on failure"| Redis
    Proxy -->|"INSERT ledger & audit"| Postgres
    Proxy -->|"XADD stream:settlements\n(post-2xx only)"| Redis

    Dashboard <-->|"Instant kill-switch\nfw:frozen:{id}"| Redis
    Dashboard <-->|"Routes, policies, RBAC,\nread-only ledger"| Postgres

    Redis -->|"Consumer group"| Settler
    Settler -->|"INSERT settlement_events"| Postgres
    Settler -->|"settle()"| Splitter
    Splitter -->|"receiveWithAuthorization"| USDC
    USDC --> Recipients
```

---

## Verified Base Sepolia Deployment

Live end-to-end deployment, source verification, and canary settlement executed on Base Sepolia (`chainId = 84532`). No secrets or private keys are tracked in this repository.

| Component | Identifier | BaseScan Sepolia | Status / Notes |
| --- | --- | --- | --- |
| `PaymentSplitter` | `0x6d2Ba90D5bb071EB8143B9fcE2ad3894Bb316B9B` | [View Contract](https://sepolia.basescan.org/address/0x6d2Ba90D5bb071EB8143B9fcE2ad3894Bb316B9B) | **Verified** (`Pass - Verified`, Etherscan v2 / BaseScan); `MAX_FEE_BPS = 500`; stateless zero balance at rest |
| `Circle USDC (Base Sepolia)` | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | [View Token](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) | Official Circle EIP-3009 USDC (`chainId = 84532`, `USDC_EIP712_NAME="USDC"`, version `2`) |
| `Canary Settlement ($0.10)` | `0x3e2f062ade22aa3b1bbddccd1d9097387b3e64e49608b0b814774793f98e3498` | [View Tx](https://sepolia.basescan.org/tx/0x3e2f062ade22aa3b1bbddccd1d9097387b3e64e49608b0b814774793f98e3498) | Block `79419112`, `100,000` micro-USDC @ `150 bps` — exact split **`98.5% / 1.5% / 0`** (`payer -100,000`, `provider +98,500`, `treasury +1,500`, `splitter 0`) |

---

## Security & Performance Benchmarks

All numbers below are recorded directly from repository test suites (see [`docs/prd/STATUS.md`](docs/prd/STATUS.md) and [`docs/security/phase5-hardening-report.md`](docs/security/phase5-hardening-report.md)).

| Check / Benchmark | Result | Details |
| --- | --- | --- |
| Smart Contract Static Analysis (`Slither`) | **0 High / 0 Medium / 0 Low** | 102 detectors, 1 Informational (`naming-convention` on `PaymentSplitter.USDC`) |
| Smart Contract Tests (`Foundry`) | **28 / 28 passed** | Includes 1,000 fuzz runs, 256×32 (8,192 calls) invariant runs (0 reverts), and Base Mainnet script checks |
| Core Protocol Fuzzing (`proptest`) | **12,500 cases, 0 panics** | 5 properties × 2,500 (`split_fee`, MCP parser, Base64 cap, EIP-3009 high-`s` rejection) |
| 100-Way Nonce Replay Storm (`SEC-01`) | **1 settled / 99 rejected** | `409 NONCE_REPLAY_DETECTED`, `0` 5xx, exact Anvil balance delta |
| 100-Way TOCTOU Daily Cap Storm (`SEC-02`) | **5 settled / 95 rejected** | `403 DAILY_LIMIT_EXCEEDED`, `0` 5xx, exact Redis + Anvil parity |
| Load & Latency (`k6`, `--release` build) | **2.15 ms p95 overhead** | 107,028 reqs @ 2,097.12 RPS; `402` challenge p95 `12.98 ms`; `0` unexpected 5xx |
| Hardened Containers | **Distroless `UID 65532:65532`** | `gcr.io/distroless/cc-debian12:nonroot`, zero `/bin/sh` (`proxy` 33.2 MiB, `settler` 38.9 MiB), `read_only`, `cap_drop: [ALL]` |
| Production Signer (`AwsKmsSigner`) | **AWS KMS SigV4 + EIP-2 low-`s`** | SPKI DER -> EVM address derivation, ASN.1 DER -> low-`s` normalization; `local_dev` rejected when `PAY402_ENV=production` |

---

## Local Quickstart

Prerequisites: Rust stable, Docker & Docker Compose, Node.js 24, Python 3.11+ (Foundry falls back to Docker automatically via `Makefile`).

### 1. Start Infrastructure, Migrate, and Deploy Contracts to Local Anvil

```bash
cp .env.example .env
make infra-up
make migrate
make contracts-deploy-local
```

Copy the printed `MockUSDC` and `PaymentSplitter` addresses into `.env` (`USDC_CONTRACT_ADDRESS`, `SPLITTER_CONTRACT_ADDRESS`). For local Anvil development only, set `PAY402_ALLOW_LOCAL_UPSTREAM=true`, `PAY402_COOKIE_SECURE=false`, and a throwaway Anvil key in `RELAYER_PRIVATE_KEY` (never pass `RELAYER_PRIVATE_KEY` to `pay402-proxy` or `apps/dashboard`).

### 2. Run Services & Dashboard

```bash
# Terminal 1 — Public Data Plane (strictly strip RELAYER_PRIVATE_KEY)
set -a && source .env && set +a
env -u RELAYER_PRIVATE_KEY cargo run --bin pay402-proxy

# Terminal 2 — Isolated Settlement Worker (sole reader of RELAYER_PRIVATE_KEY)
set -a && source .env && set +a
cargo run --bin pay402-settler

# Terminal 3 — Control Plane Dashboard (http://127.0.0.1:3000, strip RELAYER_PRIVATE_KEY)
cd apps/dashboard && npm ci && env -u RELAYER_PRIVATE_KEY npm run dev
```

### 3. Run Verification Suites

```bash
make check && make test            # Rust fmt, clippy (-D warnings), unit + proptest suites
make contracts-test                # Foundry unit, fuzz, invariant & mainnet script tests
make sdk-python-test               # Python SDK tests (isolated venv)
make sdk-ts-test                   # TypeScript SDK typecheck, vitest & build
make dashboard-check && make dashboard-test && make dashboard-build
make monitor-test                  # Watchdog anomaly detector tests
make e2e-phase4                    # Full dashboard + kill-switch + Anvil E2E
make security-test                 # Adversarial SEC-01..SEC-06 suite
```

---

## SDK Examples

Both SDKs enforce strict client-side `LocalWalletFirewall` checks *before* signing EIP-3009 authorizations. All monetary values are integer micro-USDC (`1_000_000` = `$1.00`).

### Python (`pay402_agent`)

```python
import asyncio
import os
from pay402_agent import LocalWalletFirewall, Pay402AgentClient

async def main() -> None:
    firewall = LocalWalletFirewall(
        max_per_call_micro=1_000_000,
        session_budget_micro=10_000_000,
        allowed_domains=("127.0.0.1",),
        allowed_networks=("base-sepolia",),
        allowed_assets=("0x036CbD53842c5426634e7929541eC2318f3dCF7e",),
    )

    async with Pay402AgentClient(
        private_key=os.environ["AGENT_PRIVATE_KEY"],
        policy_key=os.environ["AGENT_POLICY_KEY"],
        firewall=firewall,
    ) as client:
        resp = await client.call_mcp_tool(
            "http://127.0.0.1:8080/mcp/weather",
            "weather_lookup",
            {"city": "Jakarta"},
        )
        print(resp.status_code, resp.result, resp.daily_remaining_micro)

asyncio.run(main())
```

### TypeScript (`@pay402-agent/sdk`)

```ts
import { LocalWalletFirewall, Pay402AgentClient } from "@pay402-agent/sdk";

const firewall = new LocalWalletFirewall({
  maxPerCallMicro: 1_000_000n,
  sessionBudgetMicro: 10_000_000n,
  allowedDomains: ["127.0.0.1"],
  allowedNetworks: ["base-sepolia"],
  allowedAssets: ["0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
});

const client = new Pay402AgentClient({
  privateKey: process.env.AGENT_PRIVATE_KEY!,
  policyKey: process.env.AGENT_POLICY_KEY,
  firewall,
});

const resp = await client.callMcpTool(
  "http://127.0.0.1:8080/mcp/weather",
  "weather_lookup",
  { city: "Jakarta" },
);
console.log(resp.status, resp.result, resp.dailyRemainingMicro);
```

---

## Monorepo Layout

```text
pay402-platform/
├── apps/
│   └── dashboard/          # Next.js 15 Control Plane API & multi-tenant Web UI
├── contracts/              # Solidity 0.8.24 PaymentSplitter (Foundry) & deploy scripts
├── crates/
│   └── pay402-core/        # Shared MicroUsdc(u64), pay402-v1 types, EIP-3009 & proptest fuzzing
├── docs/                   # ADRs, protocol spec, PRDs, STATUS.md, security reports & runbooks
├── infra/                  # Docker Compose (dev/prod), distroless Dockerfiles, SQL migrations, Caddy, watchdog
├── packages/
│   ├── sdk-python/         # pay402_agent async client & LocalWalletFirewall
│   └── sdk-ts/             # @pay402-agent/sdk TypeScript client & LocalWalletFirewall
├── services/
│   ├── proxy/              # Public data-plane reverse proxy & Redis Lua firewall (zero signing keys)
│   └── settler/            # Isolated settlement worker & AWS KMS signer (sole signing boundary)
└── tests/                  # Mock upstream, E2E drivers, SEC-01..06 suite, k6 load & agent simulation
```

## Key Documentation

- Architecture & Security Rules: [`AGENTS.md`](AGENTS.md)
- ADR-001 (Tech Stack & Monorepo Foundation): [`docs/adr/001-tech-stack.md`](docs/adr/001-tech-stack.md)
- Protocol Specification (`pay402-v1`): [`docs/protocol/pay402-v1.md`](docs/protocol/pay402-v1.md)
- Implementation & Verification Status: [`docs/prd/STATUS.md`](docs/prd/STATUS.md)
- Threat Model: [`docs/security/threat-model.md`](docs/security/threat-model.md)
- Slither Smart Contract Report: [`docs/security/slither-report-phase1.md`](docs/security/slither-report-phase1.md)
- Phase 5 Hardening & Load Report: [`docs/security/phase5-hardening-report.md`](docs/security/phase5-hardening-report.md)
- Incident Response Runbook: [`docs/security/incident-runbook.md`](docs/security/incident-runbook.md)
- Mainnet Launch Checklist: [`docs/security/mainnet-launch-checklist.md`](docs/security/mainnet-launch-checklist.md)
- Security Policy: [`SECURITY.md`](SECURITY.md)
- License: [`LICENSE`](LICENSE) (MIT)

