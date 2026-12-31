# ADR-001: Technology Stack & Monorepo Foundation

- **Status:** Accepted
- **Phase:** Fase 0 (`PRD-00-INFRASTRUCTURE-FOUNDATION.md`)

## Decision

1. **Core Backend & Data Plane — Rust Workspace (Edition 2021, `resolver = "2"`):**
   - Shared domain crate `crates/pay402-core` holding zero-float `MicroUsdc(u64)`, `pay402-v1` protocol types, and MCP JSON-RPC classification.
   - Strictly separated binaries: `services/proxy` (Axum public data plane, no signing keys) and `services/settler` (isolated settlement worker, sole reader of `RELAYER_PRIVATE_KEY`).
2. **Primary Ledger & Config Store — PostgreSQL 16 (`BIGINT` micro-USDC):**
   - Uses built-in `gen_random_uuid()`, strict `CHECK` constraints, composite audit/dashboard indexes, and restricted `NOLOGIN` DB roles enforcing append-only audit semantics on `payment_ledger` and `audit_events`.
3. **Firewall State Store — Redis 7 (AOF enabled):**
   - Runs with `--appendonly yes` to prepare for atomic Lua-scripted kill-switch, nonce anti-replay, loop detection, and daily budget enforcement in Phase 3.
4. **Local Chain Simulation — Foundry Anvil (`chain-id 84532`):**
   - Runs via `ghcr.io/foundry-rs/foundry:latest` bound to `127.0.0.1:8545`, matching Base Sepolia's chain ID for Phase 1 smart contract development.
5. **JS/TS Workspace — `pnpm` Workspace:**
   - Covers `apps/*` (`apps/dashboard`) and `packages/sdk-ts` for Phase 3/4.
6. **Local Port Isolation:**
   - All Docker services bind strictly to `127.0.0.1` (`5432`, `6379`, `8545`).

## Consequences

- Zero floating-point arithmetic for monetary values across Rust (`u64`/`u128`), SQL (`BIGINT`), and Solidity (`uint256`).
- Process isolation between proxy and settler is enforced at the crate, env, and DB-role boundaries.

