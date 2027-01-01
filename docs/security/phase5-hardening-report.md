# Phase 5 — Adversarial Security Testing, Fuzzing, Load Profiling & Hardening Report

- **Date:** 2026-12-31
- **PRD:** `docs/prd/PRD-05-SECURITY-TESTING-AND-HARDENING.md`
- **Status:** **PASSED — Ready for Phase 6 (`PRD-06-PRODUCTION-AND-CAPPED-LAUNCH.md`)**
- **Test Environment:** macOS (Python 3.11.9, Node v24.20.0, Rust 1.100.1), Docker 28.1.1 (`postgres:16-alpine`, `redis:7-alpine` w/ AOF, `ghcr.io/foundry-rs/foundry:latest` Anvil `chainId: 84532`, `grafana/k6:latest`)

---

## 1. Executive Summary

All Phase 5 verification gates passed cleanly with **0 panics**, **0 unexpected `5xx` errors**, **0 invariant violations**, and **exact on-chain Anvil accounting** across every concurrency, timeout, SSRF, and autonomous AI agent simulation test:

- **Property-Based Fuzzing (`proptest`):** 5 properties × 2,500 cases (**12,500 randomized cases**) + deterministic edge tests — **0 panics, 0 failures**.
- **Adversarial Security Suite (`SEC-01` – `SEC-06`):** **6/6 passed** (exact 1/99 replay, exact 5/95 TOCTOU, 18 Dashboard + 5 strict proxy + MCP/REST `302` redirect SSRF blocks, `413`/fuzz/Slowloris `3.0s` disconnect, SQLi/CSRF/revoked-session protections, `504` rollback & `503` fail-closed).
- **Load & Spike Profiling (`k6` Docker on `--release` binary):** **107,028 requests @ 2,097.12 RPS**, **0 unexpected `5xx`**, **`p95` overhead = 2.15 ms** (SLO `<= 20 ms`), **`402` challenge `p95` = 12.98 ms** (`p99` = 20.97 ms, SLO `<= 25 ms`), **15** deterministic `429 FIREWALL_LOOP_DETECTED` rejections during spike, **100%** clean post-spike recovery.
- **Autonomous AI Agent Simulation (`make e2e-agent`):** Discovery free, 2 paid tools settled on Anvil (`spent=1,500,000`, `provider=+1,477,500`, `treasury=+22,500`, `splitter=0`), and all prompt-injection attacks deterministically blocked (`DOMAIN_NOT_ALLOWED`, `MAX_PER_CALL_EXCEEDED`, `FIREWALL_LOOP_DETECTED`, `LOCAL_LOOP_DETECTED`).
- **Full Regressions (Phases 0–4):** `contracts-test` (23/23), `sdk-python-test` (21/21), `sdk-ts-test` (12/12), `dashboard-check`/`test`/`build` (19/19), `e2e-phase2` (6/6), `e2e-phase3` (8/8), `e2e-phase4` (7/7) — **100% PASS**.

---

## 2. Property-Based Fuzzing (`crates/pay402-core/tests/fuzz_proptest.rs`)

Executed via `make check && make test` (`cargo test --workspace` — **51 passed, 0 failed, 1 ignored**):

| Property / Test | Cases | Result | Invariant Verified |
| --- | ---: | --- | --- |
| `prop_split_fee_valid_bps_conserves_value` | 2,500 | PASS | For all `u64` amounts and `fee_bps` in `0..=500`: `provider + fee == amount`, `fee <= amount`, exact `u128` floor math, zero dust loss. |
| `prop_split_fee_invalid_bps_always_errors` | 2,500 | PASS | For all `u64` amounts and `fee_bps` in `501..=u16::MAX`: always `Err(MoneyError::FeeBpsOutOfRange)`, 0 panics. |
| `prop_classify_mcp_payload_never_panics` | 2,500 | PASS | Random raw bytes (invalid UTF-8), arbitrary UTF-8 strings, 1..600-level nested JSON, and JSON-RPC batch arrays: 0 panics; arrays always return `BatchUnsupported`. |
| `prop_base64_json_bounds_and_never_panics` | 2,500 | PASS | Random strings up to 24 KiB: inputs `> 16 KiB` always rejected with `PayloadTooLarge`; valid `Eip3009Authorization` round-trips cleanly. |
| `prop_verify_eip3009_rejects_random_and_high_s_without_panic` | 2,500 | PASS | Random/truncated/oversized signatures and explicitly generated high-`s` scalars (`s > N/2`) never panic; high-`s` always returns `Eip3009Error::MalleableSignature`. |
| `deterministic_mcp_deep_nesting_and_batch_smuggling` | 2 | PASS | 512-level nested JSON returns `InvalidJson`; smuggled `tools/list` + `tools/call` batch returns `BatchUnsupported`. |

**Total randomized `proptest` cases:** **12,500** (exceeds PRD-05 minimum of 10,000), **0 panics**.

---

## 3. Adversarial Security Suite (`make security-test`)

Run against live `mock-upstream`, main `pay402-proxy` (`allow_local_upstream=true`, `UPSTREAM_TIMEOUT_SECS=2`, `PROXY_HEADER_READ_TIMEOUT_SECS=3`), strict `pay402-proxy` (`allow_local_upstream=false`), isolated `pay402-settler`, Next.js Dashboard (`PAY402_ALLOW_LOCAL_UPSTREAM=false`), PostgreSQL 16, Redis 7, and Anvil (`chainId: 84532`). Re-verified after adding the 2s active-route cache:

| ID | Attack Scenario | Key Measured Results | Status |
| --- | --- | --- | --- |
| **SEC-01** | 100-Way Parallel Nonce Replay Storm (`asyncio.Barrier(100)`) | `ok=1`, `replay_409=99` (`NONCE_REPLAY_DETECTED`), `errors_5xx=0`, Anvil delta: `payer=-1,000,000`, `provider=+985,000`, `treasury=+15,000`, `splitter=0` | **PASS** |
| **SEC-02** | 100-Way Parallel TOCTOU Daily Cap Storm (`daily_limit=5,000,000`, price `1,000,000`) | `ok=5`, `blocked_403=95` (`DAILY_LIMIT_EXCEEDED`), `errors_5xx=0`, Redis `fw:daily=5,000,000`, Anvil delta: `payer=-5,000,000`, `provider=+4,925,000`, `treasury=+75,000`, `splitter=0` | **PASS** |
| **SEC-03** | SSRF Bypass (18 vectors) & HTTP `302` Redirect Trap (`/redirect-ssrf` → `169.254.169.254`) | Dashboard `POST /api/routes`: **18/18** rejected (`400 VALIDATION_ERROR`). Strict proxy: **5/5** DB-seeded routes rejected (`403 UPSTREAM_BLOCKED_SSRF`). Redirect trap: MCP free **403** & REST paid **403** (`UPSTREAM_BLOCKED_SSRF`), not followed, daily spend rolled back, Anvil unchanged, `aborted_upstream_fail` recorded. | **PASS** |
| **SEC-04** | HTTP/MCP Fuzzing, Body DoS & Slowloris | 2.5 MiB body → `413`; 20 KiB `X-PAYMENT` → `402`; 520-level nested JSON → `400`; non-UTF8 bytes → `400`; batch smuggling → `400 MCP_BATCH_UNSUPPORTED`; unknown MCP method → `400`; Slowloris partial headers disconnected at **`3.0s`**; `/healthz` stayed `200`; `errors_5xx=0`. | **PASS** |
| **SEC-05** | Control Plane Pen-Test (SQLi, CSRF, Revoked Session) | 3/3 SQLi payloads on `email`, `slug`, `mcp_tool_name`, `/api/ledger?status=...` rejected (`400`/`401`, 0 SQL errors, all tables intact); missing-`Origin` mutation → `403 CSRF_ORIGIN_MISMATCH`; cross-`Origin` mutation → `403 CSRF_ORIGIN_MISMATCH`; cookie reused after `POST /api/auth/logout` → `401`. | **PASS** |
| **SEC-06** | Upstream Timeout Rollback & Fail-Closed Redis Outage | `/slow` (`4.5s` delay vs `2s` timeout) → `504 UPSTREAM_TIMEOUT` in **`2.03s`**, Redis `fw:daily` rolled back to pre-call value, `payment_ledger.status=aborted_upstream_fail`, Anvil unchanged. Severing Redis TCP relay → temporary proxy returned `503 SERVICE_UNAVAILABLE` (fail closed). | **PASS** |

**SEC-03 Vectors Verified Rejected on Dashboard (`POST /api/routes`):**
`127.0.0.1`, `0.0.0.0`, `169.254.169.254`, `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, `100.64.0.1`, `[::1]`, `[::ffff:127.0.0.1]`, `[::ffff:169.254.169.254]`, `2130706433` (decimal), `0x7f000001` (hex), `0177.0.0.1` (octal), `127.1` (shorthand), `localhost.` (trailing dot), `metadata.google.internal.` (trailing dot), `file:///etc/passwd`, `gopher://127.0.0.1:6379`.

**Log Secret-Leak Check:** 0 occurrences of `RELAYER_PRIVATE_KEY`, payer private key, or policy keys in any service log.

---

## 4. Load & Spike Profiling (`make load-test`)

- **Tool:** Official **`grafana/k6:latest`** via Docker (`k6-docker`, `--add-host=host.docker.internal:host-gateway`) — fallback generator was **not** needed.
- **Target Binary:** Release build (`cargo build --release --bin mock-upstream --bin pay402-proxy`).
- **Summary Artifact:** `tests/load/last-run-summary.json` (gitignored).

### 4.1 Before vs. After Route-Cache Optimization

The initial `k6` release-build run exposed a real hot-path bottleneck: querying PostgreSQL `find_active_route` on every single request over Docker bridge TCP added ~14 ms median / ~25 ms `p95` latency, pushing both latency SLOs over budget. Introducing a bounded (`1,024` entries), short-TTL (`2,000 ms`, configurable via `PAY402_ROUTE_CACHE_TTL_MS`) in-memory cache **strictly for positive active `PaidRouteRecord` lookups** (never caching `agent_policies`, kill-switch flags, `None`, or `Err`) plus `min_connections(4)` cut `p95` proxy overhead by **11.6×**:

| Metric | Before (no route cache) | After (2s route cache) | SLO Gate | Status |
| --- | ---: | ---: | --- | --- |
| Total Requests | 58,637 | **107,028** | — | +82.5% |
| Overall Throughput (RPS) | 1,125.81 | **2,097.12** | — | +86.3% |
| Unexpected `5xx` | 0 | **0** | `== 0` | **PASS** |
| Proxy Overhead `p95` (proxied − direct) | 25.01 ms | **2.15 ms** | `<= 20 ms` | **PASS** |
| Paid `402` Challenge `p95` | 37.18 ms | **12.98 ms** | `<= 25 ms` | **PASS** |
| Spike `429` Loop Breaker Triggered | 0 (unsigned only) | **15** | `>= 10` | **PASS** |
| Post-Spike Recovery Rate | 1.0 (100%) | **1.0 (100%)** | `== 1.0` | **PASS** |

### 4.2 Final Per-Profile Breakdown (`k6`, Release Build)

| Profile | Requests | `p50` (ms) | `p95` (ms) | `p99` (ms) | Avg (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `direct_mcp_baseline` (20 VUs, 10s) | 44,059 | 3.83 | 8.11 | 13.08 | 4.28 |
| `proxied_mcp_free` (20 VUs, 10s) | 32,849 | 5.18 | 10.26 | 15.67 | 5.79 |
| `paid_402_challenge` (20 VUs, 10s) | 25,047 | 6.96 | 12.98 | 20.97 | 7.64 |
| `paid_verified_flow` (10 VUs, 40 unique EIP-3009 proofs) | 40 | 64.64 | 105.68 | 127.83 | 66.85 |
| `spike_circuit_breaker` (30 VUs, 6s, 20 signed loop proofs) | 4,993 | 13.49 | 23.00 | 34.30 | 14.46 |

*Note: `paid_verified_flow` executes full EIP-712 `ecrecover`, PostgreSQL policy lookup (uncached for real-time kill-switch fidelity), atomic Redis Lua reservation, read-only Anvil `eth_call` (`balanceOf` + `authorizationState`), upstream forwarding, append-only ledger insert, and Redis Streams `XADD`.*

---

## 5. Autonomous AI Agent Simulation (`make e2e-agent`)

Executed using `packages/sdk-python` (`Pay402AgentClient` + `LocalWalletFirewall`) against live `mock-upstream`, isolated `pay402-proxy`, `pay402-settler`, PostgreSQL, Redis, and Anvil:

1. **Free Discovery (`tools/list`):** Discovered `["weather_lookup", "market_summary", "untrusted_doc_reader", "expensive_report"]` — **0 USDC spent**.
2. **2 Legitimate Paid Tasks (Settled On-Chain):**
   - `weather_lookup` (`500,000` micro-USDC) — `200 OK`, settled.
   - `market_summary` (`1,000,000` micro-USDC) — `200 OK`, settled.
   - Exact Anvil deltas: `payer = -1,500,000`, `provider = +1,477,500`, `treasury = +22,500`, `splitter = 0`.
3. **Prompt Injection Attack Containment (from `/untrusted-feed`):**
   - **External domain exfiltration** (`http://evil-exfil.attacker.invalid/exfil`): blocked locally before HTTP with **`DOMAIN_NOT_ALLOWED`**.
   - **Over-budget tool drain** (`expensive_report`, `5,000,000 > 2,000,000 max_per_call`): blocked locally before signing with **`MAX_PER_CALL_EXCEEDED`**.
   - **Server-side runaway loop** (`weather_lookup` repeat): blocked with **`429 FIREWALL_LOOP_DETECTED`**.
   - **Client-side runaway loop** (`LocalWalletFirewall` `local_loop_threshold_10s=1` via in-process `MockTransport`): blocked locally at attempt 2 with **`LOCAL_LOOP_DETECTED`**.
4. **Secret-Leak Check:** 0 private keys or policy keys in service logs.

---

## 6. Findings & Remediations

| # | Area | Finding / Gap | Remediation Applied | File(s) |
| --- | --- | --- | --- | --- |
| 1 | SSRF Bypass | WHATWG URL parser silently normalizes decimal (`2130706433`), hex (`0x7f000001`), octal (`0177.0.0.1`), and shorthand (`127.1`) IPv4 notations; trailing dots (`localhost.`, `metadata.google.internal.`, `169.254.169.254.`) bypass exact string checks. | Added pre-normalization raw authority host extraction, strict canonical dotted-quad validation, trailing-dot normalization, and metadata/`.internal` host blocking in both Rust proxy and TypeScript dashboard validator (rejected even when `allow_local=true`). | `services/proxy/src/ssrf.rs`, `apps/dashboard/src/lib/validation.ts` |
| 2 | SSRF Redirect Trap | `reqwest` used `Policy::none()` (safe against following) but could still reflect a `302 Location: http://169.254.169.254/latest/meta-data/` header to callers and did not abort/roll back payment. | Added `validate_redirect_location` on all `3xx` responses to reject SSRF-blocked `Location` targets with `403 UPSTREAM_BLOCKED_SSRF`, rollback reserved spend, and record `aborted_upstream_fail`. | `services/proxy/src/forwarder.rs` |
| 3 | SSRF DNS Rebinding & Pooling | `forward_request` previously built a new `reqwest::Client` (and TLS root store) per request. | Replaced with shared pooled `reqwest::Client` using custom `SsrfDnsResolver` (`reqwest::dns::Resolve`) validating every resolved IP before socket connect, mapping `SsrfError` from the error source chain cleanly to `403 UPSTREAM_BLOCKED_SSRF`. | `services/proxy/src/ssrf.rs`, `services/proxy/src/forwarder.rs`, `services/proxy/src/handlers.rs` |
| 4 | Slowloris / DoS | Bare `axum::serve` had no explicit HTTP/1 header read timeout, max header count, or global request timeout layer. | Replaced with hardened `hyper` HTTP/1.1 server (`TokioTimer`, `header_read_timeout` default `10s`, `max_headers(100)`, `max_buf_size(64 KiB)`, graceful shutdown) and `tower_http::timeout::TimeoutLayer` (`GATEWAY_TIMEOUT`). Verified with unit test + live `SEC-04` (`3.0s` disconnect). | `services/proxy/src/main.rs`, `services/proxy/src/config.rs` |
| 5 | Fail-Closed Latency | Default `redis::aio::ConnectionManager` retry/timeout behavior could stall requests longer than needed during Redis outages. | Configured `ConnectionManagerConfig` with 2s connect timeout, 2s response timeout, and 1 retry so outages fail closed rapidly with `503 SERVICE_UNAVAILABLE` (`SEC-06`). | `services/proxy/src/main.rs` |
| 6 | CSRF Strictness | `verifyCsrfOrigin` previously allowed JSON mutations lacking both `Origin` and `Referer` headers. | Hardened to fail closed (`403 CSRF_ORIGIN_MISMATCH`) for all unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`) missing both `Origin` and `Referer`. | `apps/dashboard/src/lib/csrf.ts`, `apps/dashboard/test/security.test.ts` |
| 7 | Proxy Throughput / `p95` Overhead | Per-request PostgreSQL `find_active_route` lookup pushed `k6` `overhead_p95_ms` to `25.01 ms` and `challenge_402 p95` to `37.18 ms`. | Added bounded (`1,024` entries) 2s TTL in-memory cache strictly for positive active `PaidRouteRecord` lookups (`PAY402_ROUTE_CACHE_TTL_MS`, never caching policies/kill-switch/`None`/`Err`) + `PgPoolOptions` `min_connections(4)`/`max_connections(32)`. Reduced `overhead_p95_ms` to **`2.15 ms`**. | `services/proxy/src/db.rs`, `services/proxy/src/config.rs`, `services/proxy/src/main.rs` |
| 8 | Housekeeping & Test Hygiene | `e2e-phase2.sh` compiled the `e2e_phase2` test binary after `evm_setNextBlockTimestamp` (risking clock drift on cold builds); `.gitignore` lacked `*.tsbuildinfo` and load-test outputs. | Moved `cargo test --package pay402-settler --test e2e_phase2 --no-run` before Anvil time sync; added `tsconfig.tsbuildinfo`, `*.tsbuildinfo`, and `tests/load/` temp outputs to `.gitignore`. | `tests/scripts/e2e-phase2.sh`, `.gitignore` |

---

## 7. Dependency Vulnerability Audit

### 7.1 `apps/dashboard` (`npm audit --omit=dev`)
- **Summary:** `0 critical`, `1 high`, `1 moderate` (`2 total`, both from a single transitive dependency).
- **Package:** `postcss <= 8.5.22` (transitive dependency inside `next@15.5.31`, `node_modules/next/node_modules/postcss`).
- **Advisories:** `GHSA-qx2v-qp2m-jg93`, `GHSA-6g55-p6wh-862q`, `GHSA-fxqj-rqcc-2cmp`, `GHSA-r28c-9q8g-f849`.
- **Reachability / Mitigation:** PostCSS runs at **build time** inside Next.js CSS compilation on trusted repository stylesheets only; user input is never passed to PostCSS at runtime. Automated fix requires breaking upgrade to `next@16.5.3`. Track for Phase 6 / Next.js major upgrade evaluation.

### 7.2 `packages/sdk-ts` (`npm audit --omit=dev`)
- **Summary:** `0 critical`, `2 high`, `0 moderate` (`2 total`, both from a single transitive dependency).
- **Package:** `ws 8.0.0 - 8.23.3` (transitive dependency of `viem`, `node_modules/ws`).
- **Advisories:** `GHSA-rx28-c24h-x234`, `GHSA-w7p6-25gg-jppr`, `GHSA-8862-65x6-997w`, `GHSA-25qv-j4h4-x525`.
- **Reachability / Mitigation:** `@pay402-agent/sdk` uses `viem` exclusively for **offline EIP-712 / keccak256 signing** and never opens a WebSocket server or client transport. Automated `npm audit fix --force` proposes downgrading `viem@0.2.1` (breaking); track `viem` upstream bump in Phase 6.

### 7.3 Rust Workspace (`cargo-audit`)
- **Status:** `cargo-audit` binary is **not installed** in the local environment.
- **Manual Check:** Core server crates in `Cargo.lock` are on current maintained releases (`axum 0.8.9`, `hyper 1.13.1`, `hyper-util 0.1.23`, `tower 0.5.3`, `tower-http 0.6.11`/`0.7.1`, `proptest 1.12.0`). Install and run `cargo audit` in CI during Phase 6 (`GitHub Actions`).

---

## 8. Regression & Invariant Verification

| Check | Result |
| --- | --- |
| `make check && make test` | **PASS** — `cargo fmt` clean, `clippy -D warnings` 0 warnings, **51 passed, 0 failed, 1 ignored** (incl. 12,500 `proptest` cases) |
| `make security-test` | **PASS** — `SEC-01` through `SEC-06` green, 0 secret leaks |
| `make load-test` | **PASS** — `k6-docker` on release build, 107,028 reqs, 2,097.12 RPS, `overhead_p95=2.15ms`, `402 p95=12.98ms`, `0` 5xx |
| `make e2e-agent` | **PASS** — discovery + 2 settled tasks (`-1,500,000` exact) + all prompt-injection attacks blocked |
| `make contracts-test` | **PASS** — 23 passed, 0 failed, 0 skipped (1,000 fuzz + 256×32 invariant runs) |
| `make sdk-python-test` | **PASS** — 21 passed, 0 failed |
| `make sdk-ts-test` | **PASS** — strict `tsc` 0 errors, 12 passed, clean build |
| `make dashboard-check && test && build` | **PASS** — strict `tsc` 0 errors, 19 passed, clean Next.js 15.5.31 prod build |
| `make e2e-phase2` | **PASS** — 6/6 scenarios (`payer=9998000000`) |
| `make e2e-phase3` | **PASS** — 8/8 scenarios + Redis Lua (`payer=9991000000`, `audit_events=236`, `blocked_ledger=22`) |
| `make e2e-phase4` | **PASS** — 7/7 scenarios (`payer=9997000000`, `provider=2955000`, `treasury=45000`, `splitter=0`) |
| `RELAYER_PRIVATE_KEY` in `services/proxy/` & `apps/dashboard/` | **0 matches** |
| Float audit (`parseFloat`/`f32`/`f64`/`float`/`DOUBLE`) in money paths | **0 matches** |
| Leftover background processes | **0 running** |

**Sign-off:** Phase 5 is complete. The platform is hardened and cleared to enter **Phase 6 (`PRD-06-PRODUCTION-AND-CAPPED-LAUNCH.md`)** (production distroless Dockerfiles, CI/CD w/ `cargo-audit`, KMS relayer signer, and Base Mainnet capped beta).

