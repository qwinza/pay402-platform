# Pay402 Platform — Implementation Status

**Overall Project Status:** **PRODUCTION READY (Capped Beta)**

## Phase Summary

| Phase | PRD | Status | Notes |
| --- | --- | --- | --- |
| Fase 0 | `PRD-00-INFRASTRUCTURE-FOUNDATION.md` | **DONE** | All 5 acceptance criteria passed; ready for Fase 1 (`PRD-01-SMART-CONTRACT.md`). |
| Fase 1 | `PRD-01-SMART-CONTRACT.md` | **DONE** | All 7 acceptance criteria passed (build, 23 Foundry tests w/ 1,000 fuzz & 256×32 invariant runs, Slither 0 High / 0 Medium, Anvil local deploy verified via `cast call`, Phase 0 regression 25/25); ready for Fase 2 (`PRD-02-CORE-PROXY-AND-SETTLER.md`). |
| Fase 2 | `PRD-02-CORE-PROXY-AND-SETTLER.md` | **DONE** | All 5 acceptance criteria passed (`make check` 0 warnings, `make test` 38/38 + 1 ignored e2e, `make infra-up && make migrate` idempotent 2×, `make e2e-phase2` 6/6 scenarios w/ exact Anvil balances, `make contracts-test` 23/23 + zero isolation/float violations); ready for Fase 3 (`PRD-03-WALLET-FIREWALL-AND-SDK.md`). |
| Fase 3 | `PRD-03-WALLET-FIREWALL-AND-SDK.md` | **DONE** | All 6 acceptance criteria passed (`make check && make test` 0 warnings / 43/43 incl. live Redis Lua, `make sdk-python-test` 21/21, `make sdk-ts-test` strict `tsc` + 12/12 `vitest` + build, `make migrate` 2× idempotent w/ strict least-privilege `pay402_proxy`, `make e2e-phase3` 8/8 incl. exact 2/20 TOCTOU concurrency split & `blocked_ledger=22`, `make e2e-phase2` 6/6 + `make contracts-test` 23/23 + zero isolation/float/process violations); ready for Fase 4 (`PRD-04-DASHBOARD-AND-CONTROL-PLANE.md`). |
| Fase 4 | `PRD-04-DASHBOARD-AND-CONTROL-PLANE.md` | **DONE** | All 5 acceptance criteria passed (`make migrate` 2× idempotent w/ `sessions` & least-privilege `pay402_dashboard`, `make dashboard-check && make dashboard-test && make dashboard-build` strict `tsc` 0 errors / 19/19 `vitest` / clean Next.js 15.5.31 prod build, `make e2e-phase4` 7/7 incl. anti-IDOR, instant kill-switch & exact Anvil balances, full regressions `check`/`test`/`sdk-python`/`sdk-ts`/`contracts`/`e2e-phase2`/`e2e-phase3` + zero isolation/float/process violations); ready for Fase 5 (`PRD-05-SECURITY-TESTING-AND-HARDENING.md`). |
| Fase 5 | `PRD-05-SECURITY-TESTING-AND-HARDENING.md` | **DONE** | All 7 acceptance criteria passed (`make check && make test` 0 warnings / 51/51 incl. 12,500 `proptest` cases + Slowloris/302-redirect/SSRF tests, `make security-test` SEC-01 1/99 & SEC-02 5/95 w/ exact Anvil balances & SEC-03..SEC-06 green, `make load-test` via `k6-docker` on release build: 107,028 reqs @ 2,097.12 RPS, `overhead_p95=2.15ms`, `402 p95=12.98ms`, `0` 5xx, `spike_429=15`, `recovery=100%`, `make e2e-agent` discovery + 2 settled + prompt injection blocked, full Fase 0–4 regressions + `docs/security/phase5-hardening-report.md`); ready for Fase 6 (`PRD-06-PRODUCTION-AND-CAPPED-LAUNCH.md`). |
| Fase 6 | `PRD-06-PRODUCTION-AND-CAPPED-LAUNCH.md` | **DONE** | All 7 acceptance criteria passed (`make check && make test` 0 warnings / 61/61 incl. `AwsKmsSigner`, prod guard & live Redis Lua beta cap, `contracts-test` 28/28 incl. `DeployBaseMainnetTest` 5/5 + Slither 0 High/Medium, `monitor-test` 6/6, 3 hardened non-root `65532:65532` Docker images + zero `/bin/sh` distroless + valid prod compose, `e2e-phase6` PROD-01..06 w/ Mock AWS KMS Anvil settlement & webhook cooldown, CI YAML valid + runbook/checklist complete, full Fase 0–5 regressions green + zero isolation/float/process violations). |
| Fase 7 | `PRD-07-DEMO-VIDEO-PIPELINE.md` | **DONE** | Isolated Remotion + `@remotion/google-fonts` (`Inter`, `JetBrains Mono`) + Playwright + FFmpeg pipeline in `tools/demo-video/` overhauled to Swiss editorial infrastructure design (`#09090B` + `64px` grid, `#111113`, `1px solid #27272A`, Base Blue `#0052FF` accent, zero glow/pills/traffic-lights). Renders 90.0s (`2700` frames) `1920x1080` `30 fps` H.264 `yuv420p` `+faststart` + stereo AAC MP4 (`3.92 MB`), 2-column `pay402-demo-thumbnail.png` (explicit `95 / 100 TOCTOU attacks blocked`), and `3x2` `pay402-demo-contact-sheet.png`. |
| Fase 8 | `PRD-08-AGNOSTIC-SDK-FIREWALL.md` | **DONE** | Facilitator-agnostic standalone firewall mode (`mode="agnostic"`, `Pay402FirewallClient`, TS `createFirewallFetch`) across `packages/sdk-python` & `packages/sdk-ts` w/ normalized Pay402 + x402 v1/v2 parsing, SSRF-safe scheme/IP guards, cross-chain USDC checks, atomic JSON file daily spend persistence, local Kill-Switch (`freeze()` / `PAY402_KILL_SWITCH=1`), `on_decision` audit hook, and 2 zero-infra quickstarts. `make sdk-python-test` **29/29**, `make sdk-ts-test` strict `tsc` + **18/18** + clean build, `make check` **0 warnings/errors**; `contracts/` & `services/proxy/` untouched; no version bump/tag (`v0.1.0-beta.3` deferred to Fase 11). |

---

## Fase 8 — Facilitator-Agnostic SDK Firewall & 5-Minute Zero-Infra Quickstart (Completed 2027-01-03)

### Files Created / Modified
- **PRD:** `docs/prd/PRD-08-AGNOSTIC-SDK-FIREWALL.md` (canonical specification for `mode="gateway"|"agnostic"`, normalized x402 v1/v2 + `pay402-v1` parsing, 5-layer pre-sign guards, `on_decision` audit hook, atomic `JsonFileSpendStore`, and quickstart acceptance criteria).
- **Python SDK (`packages/sdk-python/` — version kept at `0.1.0b2`):**
  - `src/pay402_agent/crypto.py`: Base/Base Sepolia Circle USDC constants, `normalize_network_and_chain_id`, strict integer parser, `parse_http_402_challenge` (`X-PAYMENT-REQUIRED` → `PAYMENT-REQUIRED` → JSON `accepts[]`), `parse_payment_response_header`, x402 v1/v2 EIP-3009 signing with capped `<= 120s` window and low-`s` normalization.
  - `src/pay402_agent/firewall.py`: `FirewallDecisionEvent`, `InMemorySpendStore`, atomic `JsonFileSpendStore` (`0o600`, temp+replace, fail-closed `STATE_STORE_CORRUPT`), `mode="agnostic"` defaults, `daily_limit_micro_usdc`, SSRF-safe scheme & IP checks (incl. IPv4-mapped IPv6), cross-chain USDC mismatch guard, `freeze()`/`unfreeze()` + `PAY402_KILL_SWITCH` env var, `on_decision` callback (fail-closed on `ALLOW`), and `now_ms()`.
  - `src/pay402_agent/client.py`: `Pay402AgentClient` `mode` option + `follow_redirects=False` + `verify_not_frozen` + `parse_http_402_challenge` using `firewall.now_ms()`, and `Pay402FirewallClient` standalone wrapper.
  - `src/pay402_agent/__init__.py`: exported new public API while preserving 100% backward compatibility.
  - `tests/test_agnostic.py`: 8 comprehensive unit/integration tests.
- **TypeScript SDK (`packages/sdk-ts/` — version kept at `0.1.0-beta.2`):**
  - `src/crypto.ts`: Base/Base Sepolia Circle USDC constants, `normalizeNetworkAndChainId`, strict unsigned integer parser, `parseHttp402Challenge`, `parsePaymentResponseFromHeaders`, x402 v1/v2 EIP-3009 signing.
  - `src/firewall.ts`: `FirewallDecisionEvent`, `InMemorySpendStore`, atomic `JsonFileSpendStore`, `mode: "agnostic"` defaults, `dailyLimitMicroUsdc`, SSRF-safe scheme & IPv4/IPv6 checks, cross-chain USDC guard, `freeze()`/`unfreeze()` + `PAY402_KILL_SWITCH` env var, `onDecision` callback, and `nowMs()`.
  - `src/client.ts`: `Pay402AgentClient` `mode` option + `redirect: "manual"` + `verifyNotFrozen` + `parseHttp402Challenge` using `firewall.nowMs()`, `Pay402FirewallClient` (incl. `wrapFetch()`), and `createFirewallFetch`.
  - `src/index.ts`: exported all new public API and types.
  - `test/agnostic.test.ts`: 6 comprehensive Vitest tests.
- **Zero-Infra Quickstart Examples (`examples/`):**
  - `examples/standalone-firewall-python/quickstart.py` (self-contained mock x402 v2 server + `< 25` lines core firewall usage).
  - `examples/standalone-firewall-ts/quickstart.ts` (self-contained `node:http` mock x402 v2 server + `< 25` lines core firewall usage).

### Acceptance Criteria Verification Results
- [x] **1. `make sdk-python-test`** — exit code `0`, **29 passed, 0 failed** (`1.65s`, Python 3.11.9 venv: 21 existing + 8 new `test_agnostic.py`).
- [x] **2. `make sdk-ts-test`** — exit code `0`: `tsc --noEmit` strict **0 errors**, `vitest run` **4 files, 18 passed, 0 failed** (`2.70s`: 12 existing + 6 new `agnostic.test.ts`), clean `dist/` build.
- [x] **3. Zero-Infra Quickstart Runs** — both exited `0`:
  - `quickstart.py`: `/cheap` → `ALLOW OK` (`HTTP 200 {'ok': True, 'paidMicroUsdc': '100000'}`), `/expensive` → `BLOCKED (MAX_PER_CALL_EXCEEDED)`, post-`freeze()` `/cheap` → `BLOCKED (KILL_SWITCH_ACTIVE)`.
  - `quickstart.ts`: `/cheap` → `ALLOW OK` (`HTTP 200 {"ok":true,"paidMicroUsdc":"100000"}`), `/expensive` → `BLOCKED (MAX_PER_CALL_EXCEEDED)`, post-`freeze()` `/cheap` → `BLOCKED (KILL_SWITCH_ACTIVE)`.
- [x] **4. `make check`** — exit code `0`: `cargo fmt --all -- --check` clean, `cargo clippy --workspace --all-targets -- -D warnings` **0 warnings, 0 errors**.
- [x] **5. Scope & Security Invariants** — `git diff --name-only contracts/ services/proxy/` empty; SDK versions unchanged (`0.1.0b2` / `0.1.0-beta.2`, no release tag created); zero-float audit **0 matches**; `RELAYER_PRIVATE_KEY` isolation audit **0 matches**.

---

## Base Sepolia Testnet Verification (Completed 2027-01-01)

Live deployment, contract verification, and end-to-end EIP-3009 canary settlement executed on Base Sepolia (`chainId=84532`) against official Circle USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`). Zero secrets or private keys are recorded in this document or tracked in Git.

- **Network:** Base Sepolia (`chainId=84532`, `https://sepolia.base.org`)
- **Circle USDC:** `0x036CbD53842c5426634e7929541eC2318f3dCF7e`
- **PaymentSplitter:** `0x6d2Ba90D5bb071EB8143B9fcE2ad3894Bb316B9B` — [View on BaseScan](https://sepolia.basescan.org/address/0x6d2Ba90D5bb071EB8143B9fcE2ad3894Bb316B9B)
- **BaseScan Verification:** **Verified** (`Pass - Verified` via Foundry `--verify --verifier etherscan --chain 84532`; confirmed via Etherscan v2 `getabi`: `status=1`, `message=OK`, `abi_len=7303`; also submitted to Sourcify job `539a9503-d775-44fd-9d28-c5fd6d650076`)
- **On-Chain Constructor State Verified:** `USDC()=0x036cbd53842c5426634e7929541ec2318f3dcf7e`, `treasury()=0x4a0b82ddcdbd30cdfe249e907669c7421a21b7dc`, `owner()=0xde6f9d3892c72890479a3ca1ce01f4e73d6966fa`, `authorizedRelayers(0xdaa494b652468cbe7dbbdb3f8834ec69eefbb281)=true` (see role addresses below), `MAX_FEE_BPS()=500`
- **Public Role Addresses (non-secret):**
  - `owner`: `0xde6f9D3892C72890479a3ca1Ce01f4E73d6966fA`
  - `treasury`: `0x4A0b82dDcdbd30cDfE249e907669C7421a21B7Dc`
  - `relayer` / `deployer`: `0xDaa494B652468Cbe7dBBdB3f8834EC69eEfBB281` (`0.00010000` → `0.00009308 ETH`, total deploy + canary gas cost `6,918,432,019,651` wei)
  - `provider`: `0x5e5726F3be5D816796b9DEC08AF2D85b267E880d`
  - `payer`: `0xf1f4aEb1a9AbE1AF621E930b378b2Bf14b601842`
- **Canary `$0.10` (`100_000` micro-USDC, `150 bps` fee) Settlement:**
  - `ledger_id`: `315a27ca-17c1-4bb8-8aae-63a6786ac0a1`
  - `tx_hash`: `0x3e2f062ade22aa3b1bbddccd1d9097387b3e64e49608b0b814774793f98e3498` — [View on BaseScan](https://sepolia.basescan.org/tx/0x3e2f062ade22aa3b1bbddccd1d9097387b3e64e49608b0b814774793f98e3498)
  - Receipt: `status=0x1`, `block=79419112`
  - Exact USDC balance deltas (micro-USDC):
    - `payer`: `20000000` → `19900000` (**`-100000`**)
    - `provider`: `0` → `98500` (**`+98500`**)
    - `treasury`: `0` → `1500` (**`+1500`**)
    - `splitter`: `0` → `0` (**`0`** — stateless zero balance at rest)
- **Hygiene:** `make e2e-sepolia` exited `0` with zero secret leaks in service logs; `.env`, `.env.sepolia`, and `apps/dashboard/.env.local` remain gitignored.

---

## Fase 6 — Production Hardening, KMS/Multisig, CI/CD, Monitoring & Capped Mainnet Launch Readiness (Completed 2027-01-01)

### Files Created / Modified
- **Hygiene & Config:** `.dockerignore` (blocks `.git`, `.env*`, `target/`, `node_modules/`, `contracts/{out,cache,broadcast,lib}`, keys), `.env.example` (Phase 6 non-secret variables), `Cargo.toml` (`alloy` `consensus` feature, `async-trait`, `hmac`, `k256`), `Cargo.lock`, `Makefile` (`monitor-test`, `docker-build-prod`, `e2e-phase6`).
- **Core Protocol:** `crates/pay402-core/src/protocol.rs` (added `ErrorCode::{BetaCapExceeded, GatewayPaused}` + serialization tests).
- **Proxy Hardening (`services/proxy/src/`):** `lua/reserve_beta_cap.lua`, `lua/rollback_beta_cap.lua`, `firewall.rs` (global pause + capped beta Lua runners & live Redis tests), `metrics.rs` (isolated internal Prometheus `/metrics`), `config.rs`, `handlers.rs` (global pause `503`, per-tx/daily beta cap `403`, unified `rollback_all_reservations`), `main.rs` (`--healthcheck` flag + separate metrics listener).
- **Settler Hardening & KMS (`services/settler/`):** `Cargo.toml`, `config.rs` (`PAY402_ENV` + `SETTLER_SIGNER_MODE` fail-closed prod guard, AWS KMS config w/ secret redaction, beta cap, min ETH balance, metrics listener), `signer.rs` (`AwsKmsSigner` w/ SigV4 HTTP, SPKI DER -> EVM address, ASN.1 DER + EIP-2 low-s normalization, parity derivation, `Signer`/`TxSigner` impls, `RelayerSigner` enum, unit + mock KMS HTTP tests), `metrics.rs`, `tx_manager.rs` (double beta cap check + min ETH balance guard), `main.rs` (`--healthcheck` flag + separate metrics listener).
- **Base Mainnet Multisig Deploy Script (`contracts/`):** `script/DeployBaseMainnet.s.sol` (`block.chainid == 8453`, Base Mainnet USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, `treasury != relayer`, `owner != relayer`, `treasury.code.length > 0`, `owner.code.length > 0`), `test/DeployBaseMainnet.t.sol`.
- **Hardened Containers, Compose & Edge TLS:** `apps/dashboard/next.config.ts` (`output: "standalone"`), removed `infra/docker/.gitkeep`, `infra/docker/{proxy.Dockerfile,settler.Dockerfile,dashboard.Dockerfile}`, `infra/docker-compose.prod.yml` (3 isolated networks, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, tmpfs, CPU/RAM limits), `infra/caddy/Caddyfile.example` (blocks `/metrics*` with `403`).
- **Observability & Alerting (`infra/monitor/`):** `watchdog.py` (pure stdlib, integer-only calculations, 5 detectors, RESP2 Redis client, cooldown deduplication, fail-open dispatch, zero secret logging), `test_watchdog.py`.
- **CI/CD & Docs:** `.github/workflows/ci.yml` (4 DevSecOps jobs + `cargo-audit` + Slither + `npm audit` + Trivy), `docs/security/incident-runbook.md`, `docs/security/mainnet-launch-checklist.md`.
- **Phase 6 E2E Harness:** `tests/scripts/{e2e-phase6.sh,e2e_phase6_driver.py}` (Mock AWS KMS HTTP server + Mock Webhook receiver + PROD-01..PROD-06).

### Acceptance Criteria Verification Results
- [x] **1. `make check && PAY402_REQUIRE_REDIS_TESTS=1 make test`** — exit code `0`: `cargo fmt --all -- --check` clean; `cargo clippy --workspace --all-targets -- -D warnings` **0 warnings**; **61 passed, 0 failed, 1 ignored (`e2e_phase2`)**:
  - `pay402-core`: 30 + `fuzz_proptest` 6 (12,500 cases)
  - `pay402-proxy`: 16 (incl. live Redis `beta_cap_lua_enforces_pause_cap_and_idempotent_rollback`, `lua_scripts_enforce_all_guards_and_idempotent_rollback`, `metrics::tests::renders_expected_prometheus_metrics`)
  - `pay402-settler`: 9 (incl. `config_rejects_local_dev_signer_in_production`, `config_accepts_aws_kms_in_production_and_redacts_secrets`, `spki_der_matches_alloy_private_key_address`, `der_decode_normalizes_high_s_to_low_s_and_rejects_garbage`, `recover_parity_finds_exact_address`, `aws_kms_signer_signs_against_mock_http_server`, `renders_expected_settler_metrics`)
- [x] **2. `make contracts-build && make contracts-test && make contracts-slither`** — exit code `0`: **28 passed, 0 failed, 0 skipped** (`DeployBaseMainnetTest`: 5/5, `PaymentSplitterTest`: 22/22 incl. 1,000 fuzz runs, `PaymentSplitterInvariantTest`: 1 suite / 256 runs / 8,192 calls / 0 reverts); Slither: **0 High, 0 Medium, 0 Low, 1 Informational** (`naming-convention` on `PaymentSplitter.USDC`).
- [x] **3. `make monitor-test`** — exit code `0`: **6 passed, 0 failed** (all 5 anomaly detectors, 79%/80%/100% beta cap boundaries, Telegram/Discord/Generic Webhook payload formatters, Redis cooldown deduplication, fail-open alerting, zero secret/URL leakage).
- [x] **4. `make docker-build-prod`** — exit code `0`:
  - `pay402-proxy:prod`: `user=65532:65532`, `34,847,269 bytes` (~33.2 MiB), **no `/bin/sh` confirmed**
  - `pay402-settler:prod`: `user=65532:65532`, `40,815,029 bytes` (~38.9 MiB), **no `/bin/sh` confirmed**
  - `pay402-dashboard:prod`: `user=65532:65532`, `291,739,037 bytes` (~278.2 MiB)
  - `docker compose -f infra/docker-compose.prod.yml config --quiet`: **OK**
- [x] **5. `make e2e-phase6`** — exit code `0` (**6/6 scenarios passed, zero secret leaks**):
  - `PROD-01 (Global Emergency Pause)`: `503 GATEWAY_PAUSED` in **`6.70ms`** -> resumed `402`.
  - `PROD-02 (Capped Beta)`: per-tx overcap `403`, upstream `500` rollback=`0`, 2/2 paid calls filled global cap (`2000000`), 3rd blocked `403`.
  - `PROD-03 (Prod Guard & Mock AWS KMS Settlement)`: `PAY402_ENV=production` + `local_dev` rejected (`exit=101`); `PAY402_ENV=production` + `aws_kms` (no `RELAYER_PRIVATE_KEY`) settled 2 transactions on Anvil (`payer=-2000000`, `provider=+1970000`, `treasury=+30000`, `splitter=0`).
  - `PROD-04 (Prometheus /metrics)`: public `/metrics` returned `404`; internal proxy & settler `/metrics` returned exact expected counters.
  - `PROD-05 (Watchdog Alerting)`: 2 `CRITICAL` alerts (`settlement_dlq_nonempty`, `beta_daily_cap_100`) delivered to Mock Webhook; 2nd run suppressed by Redis cooldown; zero URL leakage.
  - `PROD-06 (Hardened Container Smoke)`: `pay402-proxy:prod` ran with `--read-only --cap-drop ALL --security-opt no-new-privileges:true --tmpfs /tmp:rw,noexec,nosuid,size=16m` and `--healthcheck` exited **`0`**.
- [x] **6. CI Workflow & Operational Docs** — `.github/workflows/ci.yml` YAML valid (`rust-security-ci`, `contracts-ci`, `sdk-and-dashboard-ci`, `container-hardening-ci`); `docs/security/incident-runbook.md` and `docs/security/mainnet-launch-checklist.md` complete.
- [x] **7. Full Phase 0–5 Regressions & Final Invariant Audits** — exit code `0`:
  - `make sdk-python-test`: **21 passed, 0 failed**.
  - `make sdk-ts-test`: strict `tsc` 0 errors, **12 passed**, clean build.
  - `make dashboard-check && make dashboard-test && make dashboard-build`: strict `tsc` 0 errors, **19 passed**, clean standalone build (`apps/dashboard/.next/standalone/server.js`).
  - `make e2e-phase2`: **6/6 passed** (`payer=9998000000`, `splitter=0`).
  - `make e2e-phase3`: **8/8 passed** + live Redis Lua (`ok_count=2`, `blocked_count=18`, `audit_events=236`, `blocked_ledger=22`, `payer=9991000000`, `splitter=0`).
  - `make e2e-phase4`: **7/7 passed** (`payer=9997000000`, `provider=2955000`, `treasury=45000`, `splitter=0`).
  - `make security-test`: **6/6 passed** (`SEC-01` 1/99, `SEC-02` 5/95, `SEC-03` 18+5+redirect blocked, `SEC-04` Slowloris `3.0s`, `SEC-05` SQLi/CSRF/revoked, `SEC-06` `504` rollback + `503` fail-closed).
  - `make e2e-agent`: **PASS** (discovery + 2 settled tasks `-1,500,000` exact + all prompt injections blocked).
  - Isolation audit (`RELAYER_PRIVATE_KEY` in `services/proxy/` & `apps/dashboard/`): **0 matches**.
  - Zero-float money audit: **0 code usages** (only 2 docstrings in `packages/sdk-python` documenting `TypeError` rejection of `float`).
  - Leftover background processes: **0 running**.

**Project status is now `PRODUCTION READY (Capped Beta)`. No live Base Mainnet broadcast was performed; follow `docs/security/mainnet-launch-checklist.md` for manual Go-Live.**

---

## Fase 5 — Adversarial Security Testing, Fuzzing, Load Profiling & Hardening (Completed 2026-12-31)

### Files Created / Modified
- **Fuzzing & Cargo Deps:** `Cargo.toml` (`proptest`, `hyper`, `hyper-util`, `tower-http` `timeout`), `Cargo.lock`, `crates/pay402-core/Cargo.toml`, `crates/pay402-core/tests/fuzz_proptest.rs` (5 properties × 2,500 = **12,500 cases** + 2 deterministic edge tests).
- **Proxy Hardening & Perf (`services/proxy/`):** `Cargo.toml`, `src/ssrf.rs` (raw authority obfuscated IPv4 check, trailing-dot normalization, metadata/`.internal` blocklist, pooled `SsrfDnsResolver`), `src/forwarder.rs` (pooled client reuse, `SsrfError` chain extraction, `3xx` `Location` SSRF block & rollback), `src/config.rs` (`PROXY_HEADER_READ_TIMEOUT_SECS`, `PROXY_REQUEST_TIMEOUT_SECS`, `PAY402_ROUTE_CACHE_TTL_MS`), `src/db.rs` (`max_connections=32`, `min_connections=4`, bounded 1,024-entry 2s active-route TTL cache — never caching policies/kill-switch/`None`/`Err`), `src/handlers.rs` (pooled client + SSRF `403` mapping), `src/main.rs` (hardened `hyper` HTTP/1.1 Slowloris server w/ `TokioTimer`, `TimeoutLayer`, Redis 2s fail-closed `ConnectionManagerConfig`, Slowloris unit test).
- **Dashboard Hardening (`apps/dashboard/`):** `src/lib/validation.ts` (obfuscated IPv4 + trailing-dot SSRF blocking), `src/lib/csrf.ts` (fail-closed `403` when both `Origin` and `Referer` missing on unsafe methods), `test/validation.test.ts`, `test/security.test.ts`.
- **Mock Upstream & Suites:** `tests/mock-upstream/src/main.rs` (`/redirect-ssrf`, `/mcp-agent`, `/untrusted-feed`), `tests/security/{run_security_suite.py,security-test.sh}`, `tests/load/{proxy_load.js,load-test.sh}` (removed `.gitkeep`), `tests/agent-e2e/{agent_simulation.py,e2e-agent.sh}`, `tests/scripts/e2e-phase2.sh` (pre-sync `e2e_phase2` test build), `Makefile` (`security-test`, `load-test`, `e2e-agent`), `.gitignore` (`tsconfig.tsbuildinfo`, `*.tsbuildinfo`, load-test temp outputs).
- **Report:** `docs/security/phase5-hardening-report.md`.

### Acceptance Criteria Verification Results
- [x] **1. `make check && make test`** — exit code `0`: `cargo fmt --all -- --check` clean; `cargo clippy --workspace --all-targets -- -D warnings` **0 warnings**; **51 passed, 0 failed, 1 ignored** (`pay402-core` 30 + `fuzz_proptest` 6 [12,500 cases], `pay402-proxy` 13, `pay402-settler` 2).
- [x] **2. `make security-test`** — exit code `0` (**6/6 passed**, re-verified after route cache):
  - `SEC-01`: 100-way replay → `ok=1`, `replay_409=99`, `errors_5xx=0`, Anvil `-1,000,000` / `+985,000` / `+15,000` / `splitter=0`.
  - `SEC-02`: 100-way TOCTOU → `ok=5`, `blocked_403=95`, `errors_5xx=0`, Redis `fw:daily=5000000`, Anvil `-5,000,000` / `+4,925,000` / `+75,000` / `splitter=0`.
  - `SEC-03`: 18/18 Dashboard SSRF vectors (`400`), 5/5 strict proxy routes (`403`), MCP/REST `302` redirect traps blocked (`403`) & rolled back.
  - `SEC-04`: 2.5 MiB body `413`, 20 KiB `X-PAYMENT` `402`, 520-level JSON `400`, non-UTF8 `400`, batch smuggling `400`, unknown MCP `400`, Slowloris closed at `3.0s`, `0` 5xx.
  - `SEC-05`: 3/3 SQLi rejected (`400`/`401`), CSRF missing/cross-origin `403`, revoked session `401`, tables intact.
  - `SEC-06`: `/slow` timeout `504 UPSTREAM_TIMEOUT` (`2.03s`) w/ Redis rollback & `aborted_upstream_fail`; Redis outage → `503 SERVICE_UNAVAILABLE`.
- [x] **3. `make load-test` (`k6-docker` on `--release` binary)** — exit code `0` (all SLO gates passed):
  - Before route cache: 58,637 reqs @ 1,125.81 RPS, `overhead_p95=25.01ms`, `402 p95=37.18ms`.
  - After 2s active-route cache: **107,028 reqs @ 2,097.12 RPS**, `unexpected_5xx=0`, **`overhead_p95=2.15ms`** (`<=20ms`), **`402 p95=12.98ms`** (`p99=20.97ms`, `<=25ms`), `spike_429_count=15`, `recovery_ok_rate=1.0`.
- [x] **4. `make e2e-agent`** — exit code `0`: free discovery + 2 paid tasks settled (`spent=1,500,000`, `provider=+1,477,500`, `treasury=+22,500`, `splitter=0`) + prompt injection blocked (`DOMAIN_NOT_ALLOWED`, `MAX_PER_CALL_EXCEEDED`, `FIREWALL_LOOP_DETECTED`, `LOCAL_LOOP_DETECTED`).
- [x] **5. Dependency Audit & Report** — `docs/security/phase5-hardening-report.md` written w/ exact `npm audit --omit=dev` advisories (`dashboard`: `postcss <=8.5.22` build-time only; `sdk-ts`: `ws 8.0.0-8.23.3` unused in offline signing) and `cargo-audit` status (not installed locally; flagged for Phase 6 CI).
- [x] **6. Full Phase 0–4 Regressions & Audits** — exit code `0`: `contracts-test` (23/23), `sdk-python-test` (21/21), `sdk-ts-test` (12/12), `dashboard-check`/`test`/`build` (19/19), `e2e-phase2` (6/6), `e2e-phase3` (8/8), `e2e-phase4` (7/7), `0` `RELAYER_PRIVATE_KEY` in `proxy`/`dashboard`, `0` float money matches, `0` leftover background processes.

**Fase 5 is signed off and ready to proceed to Fase 6 (`PRD-06-PRODUCTION-AND-CAPPED-LAUNCH.md`).**

---

## Fase 4 — Control Plane API, Multi-Tenant RBAC, Instant Kill-Switch & Next.js Dashboard (Completed 2026-12-31)

### Files Created / Modified
- **Database Migration:** `infra/migrations/0004_control_plane_auth.sql` (idempotent `accounts.password_hash` nullable + `accounts.updated_at`, `sessions` table w/ SHA-256 `token_hash` check + active lookup index, explicit least-privilege grants for `pay402_dashboard`: `payment_ledger`/`settlement_events`/`v_payment_ledger_latest` = `SELECT` only; `audit_events` = `SELECT, INSERT` only; `accounts`/`paid_routes`/`agent_policies` = `SELECT, INSERT, UPDATE`; `sessions` = `SELECT, INSERT, UPDATE, DELETE`).
- **Dashboard App Config (`apps/dashboard/` — removed `.gitkeep`, uses `npm` + `package-lock.json`):** `package.json`, `package-lock.json`, `tsconfig.json` (strict + `noUncheckedIndexedAccess`), `next.config.ts` (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`), `postcss.config.mjs`, `vitest.config.ts`.
- **Control Plane Security & Data Libraries (`apps/dashboard/src/lib/`):** `config.ts`, `money.ts` (zero-float `bigint` micro-USDC decimal parsing/formatting & fee split), `policy-keys.ts` (`agp_live_<64_hex>` + lowercase SHA-256 matching `services/proxy/src/firewall.rs`), `auth.ts` (`crypto.scrypt` + `crypto.timingSafeEqual`, dummy-hash missing-user path, `HttpOnly` `SameSite=Lax` cookie, DB sessions), `csrf.ts` (`Origin`/`Host`/`Sec-Fetch-Site`/`Referer` verification on mutations), `db.ts` (deterministic `SET ROLE pay402_dashboard` via `WeakSet<PoolClient>` + append-only `insertAuditEvent`), `redis.ts` (`fw:frozen:{id}` & `fw:daily:{id}:{YYYY-MM-DD}` batched `MGET`), `rate-limit.ts` (atomic Redis Lua sliding-window ZSET limiter), `validation.ts` (EVM regex, `fee_bps <= 500`, `daily_limit >= max_per_call`, SSRF IPv4/IPv6/mapped/metadata blocker), `http.ts`, `serializers.ts` (strictly omits `policy_api_key_hash`).
- **Control Plane REST API (`apps/dashboard/src/app/api/`):** `healthz/route.ts`, `auth/{register,login,logout,me}/route.ts`, `account/payout-wallet/route.ts` (password re-auth), `routes/route.ts`, `routes/[id]/route.ts`, `policies/route.ts`, `policies/[id]/route.ts`, `policies/[id]/freeze/route.ts` (DB + fail-safe Redis sync `503` on error), `policies/[id]/rotate-key/route.ts` (one-time reveal), `overview/route.ts`, `ledger/route.ts`, `audit/route.ts`.
- **Web UI Dashboard (`apps/dashboard/src/`):** `app/globals.css`, `app/layout.tsx`, `components/AppShell.tsx`, `components/StatusBadge.tsx`, `app/login/page.tsx`, `app/register/page.tsx`, `app/page.tsx`, `app/routes/page.tsx`, `app/firewall/page.tsx`, `app/ledger/page.tsx`.
- **Unit Tests (`apps/dashboard/test/`):** `money.test.ts`, `auth.test.ts`, `security.test.ts`, `validation.test.ts`.
- **Tooling, Config & E2E Harness:** `.gitignore` (`apps/dashboard/.next/`, `apps/dashboard/next-env.d.ts`), `.env.example` (non-secret Control Plane vars), `Makefile` (added `dashboard-check`, `dashboard-test`, `dashboard-build`, `e2e-phase4`; updated `sdk-ts-test` to prefer `npm` when `package-lock.json` exists to avoid interactive `corepack` prompt), `tests/scripts/e2e-phase3.sh` (extracted `sync_anvil_time()` and called before Scenarios 1–4 to prevent Anvil automine clock drift), `tests/scripts/{e2e-phase4.sh,e2e_phase4_driver.mjs}`.

### Acceptance Criteria Verification Results
- [x] **1. `make infra-up && make migrate && make migrate`** — exit code `0`, idempotent 2×. Verified `sessions` table, `accounts.password_hash` (nullable) & `accounts.updated_at`, and exact `information_schema.role_table_grants` for `pay402_dashboard` (`payment_ledger`/`settlement_events`/`v_payment_ledger_latest` = `SELECT`; `audit_events` = `INSERT, SELECT`; `accounts`/`paid_routes`/`agent_policies` = `INSERT, SELECT, UPDATE`; `sessions` = `DELETE, INSERT, SELECT, UPDATE`).
- [x] **2. `make dashboard-check && make dashboard-test && make dashboard-build`** — exit code `0`: `tsc --noEmit` strict **0 errors**; `vitest run` **4 test files, 19 passed, 0 failed** (`money.test.ts` 6, `validation.test.ts` 4, `security.test.ts` 5, `auth.test.ts` 4); `next build` (Next.js 15.5.31) clean (6 static pages, 15 dynamic API routes).
- [x] **3. `make e2e-phase4`** — exit code `0`, **7/7 scenarios passed** (Anvil `MockUSDC` = `0xa85233C63b9Ee964Add6F2cffe00Fd84eb32338f`, `PaymentSplitter` = `0x4A679253410272dd5232B3Ff7cF5dbB88f295319`; `block.timestamp` synced `1798707262` → `1798708499`):
  - **Initial Anvil balances (micro-USDC):** `payer=10000000000`, `provider=0`, `treasury=0`, `splitter=0`.
  - **Scenario 1 (Auth & Re-Auth Payout Wallet):** Tenant A & B registered, `HttpOnly; SameSite=Lax` cookie issued, wrong password rejected `401`, valid password updated `payout_wallet` `200`.
  - **Scenario 2 (Route + One-Time Policy Key):** MCP route `p4-mcp-weather` (`1000000` micro-USDC) + policy `p4-agent-alpha` returned `agp_live_...` once; `GET /api/policies` leaked zero raw key or `policy_api_key_hash`.
  - **Scenario 3 (Cross-Tenant Anti-IDOR):** Tenant B rejected `404` on all Tenant A route/policy `GET`/`PATCH`/`freeze`/`rotate-key` endpoints and received empty `/api/routes` & `/api/ledger`.
  - **Scenario 4 (Live Payment & Ledger/Redis Visibility):** Settled on-chain `tx=0x5d0df4a8a1a6d6895b7881f157f5d51c4878a64cf0f48791b1b3bda1efc67506`, visible in `/api/ledger` (`settled`), `/api/overview` (`gross=1000000`, `fee=15000`, `provider=985000`), and live Redis `daily_spent_micro=1000000` / `daily_remaining_micro=4000000`. Tenant B `/api/audit` contained zero Tenant A policy IDs.
  - **Scenario 5 (Instant Kill-Switch E2E):** `POST /freeze {frozen:true}` synced Redis `fw:frozen:{id}="1"` → proxy rejected `403 FIREWALL_POLICY_BLOCKED` (`KILL_SWITCH_ACTIVE`) → `POST /freeze {frozen:false}` cleared Redis → next call succeeded `200 OK` and settled.
  - **Scenario 6 (Key Rotation):** `POST /rotate-key` invalidated old key (`403 INVALID_POLICY_KEY`) and accepted new key (`200 OK`, settled).
  - **Scenario 7 (CSRF, Rate Limit & Zero-Leak Audit):** Cross-origin mutation rejected `403 CSRF_ORIGIN_MISMATCH`; repeated failed logins returned `429 RATE_LIMITED`; all 11 mandatory `audit_events` confirmed with zero `scrypt$`, `agp_live_`, password, or private-key leaks in DB or logs.
  - **Final Anvil balances (micro-USDC):** `payer=9997000000` (delta `-3000000`), `provider=2955000` (delta `+2955000`), `treasury=45000` (delta `+45000`), `splitter=0`.
- [x] **4. Full Regression & Security Audits** — exit code `0`:
  - `make check && make test`: `cargo fmt --all -- --check` clean; `cargo clippy --workspace --all-targets -- -D warnings` **0 warnings**; `cargo test --workspace` **43 passed, 0 failed, 1 ignored** (`pay402-core` 30, `pay402-proxy` 11 incl. live Redis Lua, `pay402-settler` 2, `mock-upstream` 0).
  - `make sdk-python-test`: **21 passed, 0 failed**.
  - `make sdk-ts-test`: `tsc --noEmit` **0 errors**, **3 files / 12 passed**, clean `dist/` build.
  - `make contracts-test`: **23 passed, 0 failed, 0 skipped** (incl. 1,000 fuzz & 256×32 invariant runs).
  - `make e2e-phase2`: **6/6 passed** in `4.11s` (`payer=9998000000` delta `-2000000`, `provider=1970000` delta `+1970000`, `treasury=30000` delta `+30000`, `splitter=0`).
  - `make e2e-phase3`: **8/8 passed** + live Redis Lua test (`payer=9991000000` delta `-9000000`, `provider=8865000` delta `+8865000`, `treasury=135000` delta `+135000`, `splitter=0`, `audit_events=26`, `blocked_ledger=22`).
  - Isolation audit (`grep -rn "RELAYER_PRIVATE_KEY" services/proxy/ apps/dashboard/`): **0 matches**.
  - Zero-float audit (`grep -rnE '\b(parseFloat|f32|f64|float|DOUBLE)\b' apps/dashboard/src/ crates/ services/ packages/sdk-ts/src/`): **0 matches**; `Number(` audit in `apps/dashboard/src/` showed only `Number(raw[0]) === 1` boolean flag in `rate-limit.ts`.
  - Leftover processes (`pgrep -fl 'mock-upstream|pay402-proxy|pay402-settler|next-server'`): **0 running**.

**Fase 4 is signed off and ready to proceed to Fase 5 (`PRD-05-SECURITY-TESTING-AND-HARDENING.md`).**

---

## Fase 3 — Server-Side Atomic Wallet Firewall (Redis Lua) & Dual Client SDK (Completed 2026-12-31)

### Files Created / Modified
- **Database Migration:** `infra/migrations/0003_firewall_grants.sql` (active lookup index `idx_agent_policies_key_hash_active`, `idx_audit_events_event_type_created`, explicit least-privilege grants with zero `UPDATE`/`DELETE`/`TRUNCATE` for `pay402_proxy`).
- **Core Crate (`crates/pay402-core/`):** `src/protocol.rs` (added `HEADER_FIREWALL_DAILY_REMAINING`, `ErrorCode::{FirewallPolicyBlocked, FirewallLoopDetected, FirewallRpmExceeded}`, optional `ErrorEnvelope.reason`, unit test coverage), `src/lib.rs` (re-export `HEADER_FIREWALL_DAILY_REMAINING`).
- **Public Data-Plane Proxy (`services/proxy/` — zero `RELAYER_PRIVATE_KEY`):**
  - `Cargo.toml` (added `sha2.workspace = true`), `src/config.rs` (`PAY402_REQUIRE_AGENT_POLICY`, default `false`), `src/main.rs` (`mod firewall;` + startup log field).
  - `src/lua/reserve_and_check.lua` (atomic check-and-reserve: kill-switch, nonce anti-replay, 60s sliding-window RPM ZSET, 10s sliding-window loop breaker ZSET, exact integer daily cap).
  - `src/lua/rollback_daily_spend.lua` (atomic idempotent daily spend rollback via `fw:rolledback:{request_id}`, clamped to `>= 0`, preserves nonce lock).
  - `src/firewall.rs` (SHA-256 policy key hashing, constant-time byte comparison, static policy checks incl. wallet binding/freeze/whitelist/max-per-call, Redis Lua runners, unit + live Redis Lua integration tests).
  - `src/db.rs` (`PaidRouteRecord.account_id`, `AgentPolicyRecord`, `find_policy_by_key_hash`, `NewLedgerRow.block_reason`, `insert_blocked_ledger` using `ON CONFLICT DO NOTHING` so `pay402_proxy` remains strictly `INSERT`-only on `payment_ledger`, `NewAuditEvent`, `insert_audit_event`).
  - `src/forwarder.rs` (strips upstream `X-FIREWALL-DAILY-REMAINING` to prevent spoofing).
  - `src/handlers.rs` (policy key extraction w/ zero raw logging, pre-challenge key validation, atomic firewall enforcement + Phase 2 backward-compatible fallback, rollback on RPC/ledger/XADD/upstream failures, `audit_events` + `blocked_firewall` ledger recording, `X-FIREWALL-DAILY-REMAINING` response header on `2xx`).
- **Python Client SDK (`packages/sdk-python/` — `pay402_agent`, isolated `.venv`):**
  - Removed `.gitkeep`; added `pyproject.toml`, `src/pay402_agent/{__init__.py, errors.py, crypto.py, firewall.py, client.py}`, `tests/{test_crypto.py, test_firewall.py, test_client.py}`.
- **TypeScript Client SDK (`packages/sdk-ts/` — `@pay402-agent/sdk`):**
  - Removed `.gitkeep`; added `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.build.json`, `src/{index.ts, errors.ts, crypto.ts, firewall.ts, client.ts}`, `test/{crypto.test.ts, firewall.test.ts, client.test.ts}`.
- **Tooling, Config & E2E Tests:** `.gitignore` (Python `.venv/`/cache & TS `dist/`), `.env.example` (`PAY402_REQUIRE_AGENT_POLICY=false`), `Makefile` (`sdk-python-test`, `sdk-ts-test`, `e2e-phase3`), `tests/scripts/e2e-phase2.sh` (seeded `e2e-phase2-policy` for `pk_live_super_secret_should_strip` + FK-safe cleanup), `tests/scripts/{e2e-phase3.sh, e2e_phase3_driver.py, e2e_phase3_ts_driver.mjs}`.

### Acceptance Criteria Verification Results
- [x] **1. `make check && make test`** — exit code `0`: `cargo fmt --all -- --check` clean; `cargo clippy --workspace --all-targets -- -D warnings` **0 warnings, 0 errors**; `cargo test --workspace` **43 passed, 0 failed, 1 ignored (`e2e_phase2`)**:
  - `pay402-core`: **30 passed**
  - `pay402-proxy`: **11 passed** (incl. `firewall::tests::lua_scripts_enforce_all_guards_and_idempotent_rollback` against live Redis)
  - `pay402-settler`: **2 passed**
  - `mock-upstream`: **0 tests**, ok
- [x] **2. `make sdk-python-test`** — exit code `0`, **21 passed, 0 failed, 0 warnings** (`8.08s`, Python 3.11.9 venv): Phase 1 canonical `compute_nonce` vector `0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`, strict `int` rejecting `float`/`bool`/negative, allowlists, rogue gateway abort before signing, `asyncio.Lock` concurrency (2/10), loop breaker, rollback on `502`/`504`, `repr()`/`str()` secret redaction.
- [x] **3. `make sdk-ts-test`** — exit code `0` (`20s`): `tsc --noEmit` strict mode **0 errors**, `vitest run` **3 test files, 12 passed, 0 failed**, `tsc -p tsconfig.build.json` clean build into `dist/`.
- [x] **4. `make infra-up && make migrate && make migrate`** — exit code `0`, idempotent 2×. Verified `pay402_proxy` exact grants via `information_schema.role_table_grants`: `agent_policies` = `SELECT`, `audit_events` = `INSERT`, `payment_ledger` = `INSERT` (zero `UPDATE`/`DELETE`/`TRUNCATE`). Verified indexes `idx_agent_policies_key_hash_active` and `idx_audit_events_event_type_created`.
- [x] **5. `make e2e-phase3`** — exit code `0`, **8/8 scenarios passed** + live Redis Lua test + zero secret leaks (Anvil `MockUSDC` = `0x0B306BF915C4d645ff596e518fAf3F9669b97016`, `PaymentSplitter` = `0x959922bE3CAee4b8Cd9a407cc3ac1C251C2007B1`; `block.timestamp` synced `1798706525` → `1798707149`):
  - **Initial Anvil balances (micro-USDC):** `payer=10000000000`, `provider=0`, `treasury=0`, `splitter=0`.
  - **Scenario 1 (Python SDK REST + MCP):** `200 OK`, settled (`X-FIREWALL-DAILY-REMAINING`: `9000000` → `8000000`).
  - **Scenario 2 (TypeScript SDK REST + MCP):** `200 OK`, settled (`X-FIREWALL-DAILY-REMAINING`: `7000000` → `6000000`).
  - **Scenario 3 (Atomic 20-Way TOCTOU Race):** `daily_limit=2_000_000`, price `1_000_000`, 20 parallel signed requests → **exact `ok_count: 2`, `blocked_count: 18`**, Redis `fw:daily:{race_policy_id}:{UTC_DATE} = 2000000`, both settled.
  - **Scenario 4 (Loop Circuit Breaker):** `loop_threshold_10s=3`, 3 passed/settled, 4th rejected **`429 FIREWALL_LOOP_DETECTED`**.
  - **Scenario 5 (Instant Kill-Switch):** Redis `fw:frozen:{kill_policy_id}="1"` → rejected **`403 KILL_SWITCH_ACTIVE`**.
  - **Scenario 6 (Upstream 500 Rollback + Nonce Locked):** `502 UPSTREAM_BAD_RESPONSE`, Redis daily spend unchanged (`4000000` → `4000000`), SDK local `spent_micro=0`, payer unchanged (`9991000000`), nonce replay rejected **`409 NONCE_REPLAY_DETECTED`**.
  - **Scenario 7 (Local Firewall Defense):** Python & TS both rejected `MAX_PER_CALL_EXCEEDED` locally (`http_calls=1`, `sign_calls=0`).
  - **Scenario 8 (Binding/Whitelist/Invalid Key/Audit):** verified `INVALID_POLICY_KEY`, `WALLET_BINDING_MISMATCH`, `ROUTE_NOT_WHITELISTED`; **`audit_events=24`**, **`blocked_ledger=22`** (all 5 post-verification block reasons confirmed in `payment_ledger`), **0** raw key leaks in `audit_events` or service logs.
  - **Final Anvil balances (micro-USDC):** `payer=9991000000` (delta `-9000000`), `provider=8865000` (delta `+8865000`), `treasury=135000` (delta `+135000`), `splitter=0`.
- [x] **6. Regressions & Security Audits** — exit code `0`:
  - `make e2e-phase2`: **6/6 scenarios passed** in `3.23s` (exact final Anvil balances: `payer=9998000000` delta `-2000000`, `provider=1970000` delta `+1970000`, `treasury=30000` delta `+30000`, `splitter=0`, zero secret leaks).
  - `make contracts-test`: **23 passed, 0 failed, 0 skipped** (`PaymentSplitterTest` 22 incl. 1,000 fuzz runs; `PaymentSplitterInvariantTest` 256 runs, 8,192 calls, 0 reverts).
  - Isolation audit (`grep -rn "RELAYER_PRIVATE_KEY" services/proxy/`): **0 matches**.
  - Zero-float audit: **0** matches in Rust (`crates/`, `services/`, `tests/mock-upstream/`), **0** float usage in Python SDK (`packages/sdk-python/src/`), **0** `parseFloat` in TS SDK (`packages/sdk-ts/src/`).
  - Leftover processes (`pgrep -fl 'mock-upstream|pay402-proxy|pay402-settler'`): **0 running**.

**Fase 3 is signed off and ready to proceed to Fase 4 (`PRD-04-DASHBOARD-AND-CONTROL-PLANE.md`).**

---

## Fase 2 — Core Reverse Proxy, SSRF Guard, EIP-3009 Verification & Isolated Settler Worker (Completed 2026-12-31)

### Files Created / Modified
- **Workspace & Tooling:** `Cargo.toml` (added `tests/mock-upstream` member and Phase 2 workspace deps `alloy-primitives`, `alloy-sol-types`, `alloy`, `sqlx`, `redis`, `reqwest`, `tower-http`, `rand`, `url`), `Makefile` (multi-file sorted `migrate` loop + `e2e-phase2` target), `.env.example` (Phase 2 non-secret config template).
- **Database Migration:** `infra/migrations/0002_settlement_events.sql` (append-only `settlement_events` table, `v_payment_ledger_latest` view using `LEFT JOIN LATERAL`, least-privilege grants with no `UPDATE`/`DELETE` to app roles, plus `GRANT SELECT ON TABLE accounts TO pay402_proxy`).
- **Core Crate (`crates/pay402-core/`):**
  - `crates/pay402-core/Cargo.toml`, `crates/pay402-core/src/lib.rs`
  - `crates/pay402-core/src/protocol.rs` (extended `PaymentRequiredChallenge`, `SettlementStatus::Queued`, `PaymentResponseHeader.ledger_id`, `ErrorCode` variants, and `SettlementEvent` with redacted `Debug` signature)
  - `crates/pay402-core/src/eip3009.rs` (NEW: `normalize_request_path`, `compute_request_hash`, `encode_nonce_preimage`, `compute_nonce` 192-byte ABI + keccak256, `ReceiveWithAuthorization` EIP-712 digest, low-s `parse_signature_vrs`, `verify_receive_with_authorization`, and unit test suite)
- **Public Data-Plane Proxy (`services/proxy/` — strict isolation, zero `RELAYER_PRIVATE_KEY`):**
  - `services/proxy/Cargo.toml`
  - `services/proxy/src/config.rs`, `services/proxy/src/ssrf.rs`, `services/proxy/src/db.rs` (`SET ROLE pay402_proxy`, append-only `INSERT`), `services/proxy/src/rpc.rs` (read-only `eth_call` for `balanceOf` & `authorizationState`), `services/proxy/src/forwarder.rs` (2 MiB cap, header sanitization, traversal guard), `services/proxy/src/handlers.rs` (REST & MCP 402 flow, Redis challenge/nonce anti-replay, post-2xx enqueue), `services/proxy/src/main.rs` (`TraceLayer`, graceful shutdown)
- **Isolated Settler Worker (`services/settler/`):**
  - `services/settler/Cargo.toml`
  - `services/settler/src/config.rs` (redacted `RELAYER_PRIVATE_KEY`), `services/settler/src/signer.rs` (`SettlementSigner` trait + `LocalPrivateKeySigner`), `services/settler/src/db.rs` (`SET ROLE pay402_settler`, append-only `settlement_events`), `services/settler/src/tx_manager.rs` (`PaymentSplitter.settle` via `alloy`, gas cap, revert vs transient classification, `splitter_bindings` wrapper), `services/settler/src/main.rs` (Redis Streams consumer group, retries w/ exponential backoff, DLQ routing, graceful shutdown)
- **Mock Upstream & E2E Tests:**
  - `tests/mock-upstream/Cargo.toml`, `tests/mock-upstream/src/main.rs` (removed `tests/mock-upstream/.gitkeep`)
  - `services/settler/tests/e2e_phase2.rs` (6-scenario `#[ignore]` integration test)
  - `tests/scripts/e2e-phase2.sh` (self-contained runner with Anvil timestamp sync, service isolation `env -u RELAYER_PRIVATE_KEY`, log secret-leak check, and `EXIT` cleanup trap)

### Acceptance Criteria Verification Results
- [x] **1. `make check`** — exit code `0`: `cargo fmt --all -- --check` clean; `cargo clippy --workspace --all-targets -- -D warnings` finished in `19.69s` with **0 warnings, 0 errors, and 0 `unused_workspace_dependencies` notices**.
- [x] **2. `make test`** — exit code `0`, **38 passed, 0 failed, 1 ignored (`e2e_phase2`)**:
  - `pay402-core`: **30 passed** (including `compute_nonce_matches_phase1_reference_vector` matching `0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`, `compute_request_hash_normalizes_and_detects_single_byte_change`, and all 6 EIP-712 verification tests including malleable high-`s` rejection).
  - `pay402-proxy`: **6 passed** (default-deny SSRF IPv4/IPv6/mapped-IPv4/metadata/scheme checks, `allow_local` loopback-only check, header sanitization, URL traversal rejection, `healthz`).
  - `pay402-settler`: **2 passed** (`config_requires_core_urls`, `config_redacts_relayer_private_key_in_debug`).
  - `mock-upstream`: **0 tests**, ok.
- [x] **3. `make infra-up && make migrate` (idempotent 2×)** — exit code `0`. Both `0001_init.sql` and `0002_settlement_events.sql` applied twice cleanly. Verified 6 tables (`accounts`, `agent_policies`, `audit_events`, `paid_routes`, `payment_ledger`, `settlement_events`) and 1 view (`v_payment_ledger_latest`). Verified grants: `pay402_settler` has `INSERT`/`SELECT` on `settlement_events` and `SELECT` on `v_payment_ledger_latest`; `pay402_proxy` and `pay402_dashboard` have `SELECT` on both; **zero** `UPDATE`/`DELETE` grants on `settlement_events` or `v_payment_ledger_latest`.
- [x] **4. `make e2e-phase2`** — exit code `0` (`24s`, `e2e_phase2_all_six_scenarios` **1 passed, 0 failed**, Anvil `MockUSDC` = `0x8A791620dd6260079BF849Dc5567aDC3F2FdC318`, `PaymentSplitter` = `0x610178dA211FEF7D417bC0e6FeD39F05609AD788`; Anvil `block.timestamp` synced `1798647197` → `1798704918`):
  - **Initial Anvil balances (micro-USDC):** `payer=10000000000`, `provider=0`, `treasury=0`, `splitter=0`.
  - **Scenario 1 (REST Happy Path):** `402` → sign EIP-3009 → `200 OK` + `X-PAYMENT-RESPONSE` (`status: "queued"`); settled on-chain `tx=0x9e6a6cb103c79beb820fbace469fbd794ff419cd883e62c2bda90e92b4dcd16e`, `gas=131532`, `provider+985000`, `treasury+15000`, `splitter=0`.
  - **Scenario 2 (MCP Free vs Paid vs Batch):** `tools/list` → `200 OK` (free); batch JSON array → `400 MCP_BATCH_UNSUPPORTED`; `tools/call` (`weather_lookup`) → `402` → sign → `200 OK` settled `tx=0x1a87b603669433390ec3e5204522228e4a21ec767e8a35d4d8cb21cd6da8af38`, `gas=97332`.
  - **Scenario 3 (Header Sanitization):** `x-payment`, `x-agent-policy-key`, and `authorization` absent upstream; `x-pay402-verified=true`, `x-pay402-payer`, and `x-pay402-request-id` (`req_*`) injected.
  - **Scenario 4 (Body Tampering):** 1-byte body modification rejected `402 PAYMENT_INVALID_PROOF`.
  - **Scenario 5 (Replay Protection):** reused `X-PAYMENT` nonce rejected `409 NONCE_REPLAY_DETECTED`.
  - **Scenario 6 (Upstream 500 No-Charge):** `502 UPSTREAM_BAD_RESPONSE`, `payment_ledger.status=aborted_upstream_fail` (`upstream_status=500`), `settlement_events` count `0`, Redis `stream:settlements` length unchanged (`2`), `payer` balance unchanged (`9998000000`).
  - **Final Anvil balances (micro-USDC):** `payer=9998000000` (delta `-2000000`), `provider=1970000` (delta `+1970000`), `treasury=30000` (delta `+30000`), `splitter=0`.
  - **Log secret-leak check:** passed (0 leaks of `RELAYER_PRIVATE_KEY` or `X-AGENT-POLICY-KEY`).
- [x] **5. Phase 1 regression & security audits** — exit code `0`:
  - `make contracts-test`: **23 passed, 0 failed, 0 skipped** (`PaymentSplitterTest` 22 incl. 1,000 fuzz runs + `CANONICAL_NONCE_VECTOR`; `PaymentSplitterInvariantTest` 256 runs, 8,192 calls, 0 reverts).
  - Isolation audit (`grep -rn "RELAYER_PRIVATE_KEY" services/proxy/`): **0 matches**.
  - Zero-float audit (`grep -rnE '\b(f32|f64|float|DOUBLE)\b' crates/ services/ tests/mock-upstream/`): **0 matches**.
  - Leftover processes (`pgrep -fl 'mock-upstream|pay402-proxy|pay402-settler'`): **0 running**.

**Fase 2 is signed off and ready to proceed to Fase 3 (`PRD-03-WALLET-FIREWALL-AND-SDK.md`).**

---

## Fase 1 — Smart Contract & On-Chain Settlement (Completed 2026-12-31)

### Local Smart Contract Toolchain Audit
- Host `forge` (`/Users/macbookpro/Library/Application Support/Herd/bin/forge`) is **Laravel Forge CLI 2.0.0**, NOT Foundry. `Makefile` explicitly detects genuine Foundry via `forge --version | grep -qi "forge Version"` and falls back to Docker `ghcr.io/foundry-rs/foundry:latest` (v1.11.0).
- `pay402_foundry_svm` Docker volume holds cached Linux `solc 0.8.24` (`uid=1000` ownership initialized for `foundry` user).
- Isolated venv `$HOME/.local/share/pay402-slither-venv`: `slither-analyzer 0.11.6`, `solc-select 1.2.0`, `solc 0.8.24+commit.e11b9ed9.Darwin.appleclang`.
- `make contracts-slither` uses an ephemeral Docker `forge` shim when host Foundry is absent so `crytic-compile 0.4.2` reads genuine `forge config --json` and `forge build --build-info` cleanly without colliding with Laravel Forge CLI.

### Files Created / Modified
- **Contracts Config & Dependencies:** `contracts/foundry.toml`, `contracts/remappings.txt`, `contracts/lib/forge-std` (v1.9.6, `.git` removed), `contracts/lib/openzeppelin-contracts/contracts` (v5.3.0 from npm tarball); removed `contracts/.gitkeep`.
- **Contracts (`src/`):** `contracts/src/interfaces/IEIP3009.sol`, `contracts/src/PaymentSplitter.sol` (`pragma solidity 0.8.24;`, OZ v5 `Ownable2Step`, `Pausable`, `ReentrancyGuard`, `SafeERC20`, `computeNonce`, `settle`, `_distributeAndEmit` helper to resolve stack-too-deep without `via_ir`, `nonReentrant` first on `settle` and `sweepAccidentalTokens`, native ETH rejection, inline `slither-disable-next-line` justifications for `locked-ether` and `incorrect-equality`, `_requireNonZero` constructor helper).
- **Tests (`test/`):** `contracts/test/mocks/MockUSDC.sol`, `contracts/test/PaymentSplitter.t.sol` (`struct Auth` + `_signAuth`/`_signAuthWithWindow` helpers, unit, fee math, access control, lifecycle, attack simulations, fuzz 1,000 runs, `computeNonce` canonical vector test), `contracts/test/PaymentSplitter.invariant.t.sol` (`_executeSettle` helper, fixed `togglePause()` reading `splitter.paused()` prior to `vm.prank(owner)`, 2 invariants).
- **Deploy Scripts (`script/`):** `contracts/script/DeployLocalAnvil.s.sol`, `contracts/script/DeployBaseSepolia.s.sol`.
- **Tooling & Docs:** `Makefile` (`contracts-build`, `contracts-test`, `contracts-slither` w/ ephemeral Docker `forge` shim, `contracts-deploy-local`), `docs/protocol/pay402-v1.md` (Section 6: canonical `computeNonce` ABI layout, EIP-712 domain/typehash, and `cast`-verified reference vector `0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`), `docs/security/slither-report-phase1.md`.
- **Rust Formatting Fix:** `services/settler/src/main.rs` (removed 1 pre-existing trailing blank line via `cargo fmt --all`).

### Acceptance Criteria Status
- [x] **1. `make contracts-build`** — exit code `0`, **0 errors, 0 Solc 0.8.24 compiler warnings** (`PaymentSplitter` runtime `3,867 B`, initcode `4,621 B`; `MockUSDC` runtime `4,188 B`). Note: 3 verified non-issue Foundry v1.11.0 `forge lint` notices remain (`missing-events-access-control`, `reentrancy-no-eth`, `reentrancy-events`) as documented in `docs/security/slither-report-phase1.md`.
- [x] **2. `make contracts-test`** — exit code `0`, **23 passed, 0 failed, 0 skipped**:
  - `PaymentSplitterTest`: **22 passed** (unit, fee math, access control, lifecycle, security attack simulations, `test_ComputeNonceReferenceVector` matching `0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`, and `testFuzz_SettleConservation` **runs: 1,000**).
  - `PaymentSplitterInvariantTest`: **1 suite passed** verifying 2 invariants (`invariant_TotalValueConserved`, `invariant_ZeroUsdcBalanceAtRest`) — **runs: 256, calls: 8,192, reverts: 0** (`rotateTreasury`: 2,737; `settle`: 2,798; `togglePause`: 2,657).
- [x] **3. `make contracts-slither`** — exit code `0` (`--fail-medium`, 11 contracts, 102 detectors): **0 High, 0 Medium, 0 Low, 1 Informational** (`naming-convention` on `PaymentSplitter.USDC`, required by PRD-01 §4.2), plus 2 documented inline false-positive suppressions (`locked-ether`, `incorrect-equality`). Full report saved to `docs/security/slither-report-phase1.md`.
- [x] **4. `make infra-up && make contracts-deploy-local`** — exit code `0`. Deployed to healthy `pay402-anvil` (`http://127.0.0.1:8545`, `eth_chainId = 0x14a34` / `84532`) and verified via `cast call`:
  - `MockUSDC`: `0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9`
  - `PaymentSplitter`: `0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9`
  - `owner`: `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`
  - `relayer`: `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC`
  - `testPayer` (minted 10,000 MockUSDC): `0x90F79bf6EB2c4f870365E785982E1f101E93b906`
  - `cast call` outputs: `MAX_FEE_BPS() = 500`, `USDC() = 0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9`, `treasury() = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8`.
- [x] **5. `docs/protocol/pay402-v1.md` updated** — Section 6 documents canonical `computeNonce` formula, 192-byte ABI layout, EIP-3009 EIP-712 spec, and verified test vector `0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`.
- [x] **6. Phase 0 regression (`make check && make test`)** — exit code `0` (`cargo fmt --all -- --check` clean, `cargo clippy --workspace --all-targets -- -D warnings` 0 Clippy warnings, `cargo test --workspace` **25 passed, 0 failed**: `pay402-core` 22, `pay402-proxy` 1, `pay402-settler` 2). Note: 2 pre-existing `cargo::unused_workspace_dependencies` manifest notices for `hex` and `sha2` remain as documented in Fase 0.
- [x] **7. `docs/prd/STATUS.md` updated** — Marked `DONE` with complete test counts, Slither summary, and local Anvil deployment addresses.

**Fase 1 is signed off and ready to proceed to Fase 2 (`PRD-02-CORE-PROXY-AND-SETTLER.md`).**

---

## Fase 0 — Foundation & Infrastructure (Completed 2026-12-30)

### Local Toolchain Audit
- `rustc 1.100.1 (20ddd0171 2026-11-25)` — OK
- `cargo 1.100.1 (3acc79c0c 2026-11-05)` — OK
- `rustfmt 1.11.0-stable` — OK
- `clippy 0.1.100` — OK
- `Docker 28.1.1` / `Docker Compose v2.35.1-desktop.1` — OK
- `GNU Make 3.81` — OK
- `node v24.20.0`, `npm`, `corepack` — OK
- **Missing (non-blocking for Fase 0):**
  - `pnpm` (install via `corepack enable` or `npm install -g pnpm` before Fase 3/4)
  - Host `psql` (handled cleanly by executing `psql` inside the `pay402-postgres` container in `make migrate`)

### Files Created
- **Root & Hygiene:** `Cargo.toml`, `Cargo.lock`, `pnpm-workspace.yaml`, `Makefile`, `.env.example`, `.gitignore`
- **Placeholders:** `contracts/.gitkeep`, `apps/dashboard/.gitkeep`, `packages/sdk-python/.gitkeep`, `packages/sdk-ts/.gitkeep`, `infra/docker/.gitkeep`, `tests/mock-upstream/.gitkeep`, `tests/security/.gitkeep`, `tests/load/.gitkeep`
- **Docs:** `docs/adr/001-tech-stack.md`, `docs/protocol/pay402-v1.md`, `docs/security/threat-model.md`, `docs/prd/STATUS.md`
- **Core Crate:** `crates/pay402-core/Cargo.toml`, `crates/pay402-core/src/lib.rs`, `crates/pay402-core/src/money.rs`, `crates/pay402-core/src/protocol.rs`, `crates/pay402-core/src/mcp.rs`
- **Service Skeletons:** `services/proxy/Cargo.toml`, `services/proxy/src/main.rs`, `services/settler/Cargo.toml`, `services/settler/src/main.rs`
- **Infra & DB:** `infra/docker-compose.yml`, `infra/migrations/0001_init.sql`

### Acceptance Criteria Verification Results
- [x] **1. `cargo fmt --all -- --check`** — exit code `0`.
- [x] **2. `cargo clippy --workspace --all-targets -- -D warnings`** — exit code `0`, 0 Clippy warnings/errors.
  - Note: Cargo 1.100 reports manifest notices (`cargo::unused_workspace_dependencies`) for `sha2` and `hex`, which are intentionally declared in root `[workspace.dependencies]` per PRD-00 §4.1 for upcoming phases.
- [x] **3. `cargo test --workspace`** — exit code `0`, **25 passed, 0 failed**:
  - `pay402-core`: 22 passed (`fee_bps` 0/150/500/501, `amount = 1` zero dust loss, `amount = 0`, `u64::MAX` overflow guard, `checked_add`/`checked_sub`, `TryFrom<i64>`, USD integer formatting, Base64 round-trip & `camelCase`, 16 KiB boundary & rejection, signature redaction, MCP 6 free methods, `tools/call` validation, batch array rejection, invalid JSON/structure/version/unknown method).
  - `pay402-proxy`: 1 passed (`GET /healthz` payload).
  - `pay402-settler`: 2 passed (required env validation & `RELAYER_PRIVATE_KEY` redaction).
- [x] **4. `make infra-up`** — exit code `0`. All services healthy and bound to `127.0.0.1`:
  - `pay402-postgres` (`postgres:16-alpine`): `healthy` on `127.0.0.1:5432->5432/tcp`
  - `pay402-redis` (`redis:7-alpine`, `--appendonly yes`): `healthy` on `127.0.0.1:6379->6379/tcp`
  - `pay402-anvil` (`ghcr.io/foundry-rs/foundry:latest`): `healthy` on `127.0.0.1:8545->8545/tcp` (`cast chain-id` returned `84532`)
- [x] **5. `make migrate`** — exit code `0` (verified idempotent across 2 consecutive runs).
  - `\dt` confirms 5 tables: `accounts`, `agent_policies`, `audit_events`, `paid_routes`, `payment_ledger`.
  - All 19 table `CHECK` constraints verified active via `pg_constraint` (EVM regex, SHA-256 hex regex, 32-byte hex regex, `protocol`, `price_micro_usdc`, `platform_fee_bps` 0..500, `daily_limit_micro >= max_per_call_micro`, `max_rpm > 0`, `loop_threshold_10s > 0`, `fee_micro_usdc <= amount_micro_usdc`, `status` enum set, `latency_ms >= 0`).
  - Composite indexes created: `idx_payment_ledger_policy_created_at`, `idx_payment_ledger_route_created_at`, `idx_payment_ledger_status_created_at` (plus supporting indexes on `audit_events`, `paid_routes`, `agent_policies`).
  - Restricted `NOLOGIN` roles (`pay402_proxy`, `pay402_settler`, `pay402_dashboard`) granted least-privilege append-only access on `payment_ledger` and `audit_events`.
- [x] **6. Security & Hygiene Audit**
  - Zero `f32`/`f64`/`float`/`DOUBLE` occurrences in `crates/` and `services/`.
  - `services/proxy` contains zero references to `RELAYER_PRIVATE_KEY`.
  - `.gitignore` blocks `.env`, `.env.*` (except `.env.example`), `target/`, `node_modules/`, `broadcast/`, `cache/`, `out/`, `*.pem`, `*.key`.

