# PRD-00: Monorepo Infrastructure, Database Schema & Core Domain Foundation

- **Phase:** Fase 0 — Foundation & Infrastructure
- **Status:** Ready for Implementation
- **Target Stack:** Rust Workspace (Edition 2021+), pnpm Workspace, PostgreSQL 16, Redis 7, Foundry Anvil, Docker Compose
- **Depends On:** `AGENTS.md`

---

## 1. Objective

Membangun fondasi monorepo yang bersih, deterministik, aman secara default, dan langsung bisa di-build serta diuji secara lokal. Infrastruktur ini menjadi landasan bagi Fase 1 (Smart Contract) hingga Fase 6 (Production Launch) tanpa perlu restrukturisasi ulang.

---

## 2. Scope Boundaries

### In-Scope (WAJIB Dikerjakan)

1. Inisialisasi struktur direktori monorepo lengkap (`contracts/`, `crates/`, `services/`, `apps/`, `packages/`, `infra/`, `tests/`, `docs/`).
2. Konfigurasi root **Cargo Workspace** (`Cargo.toml`) beserta skeleton compileable untuk `crates/pay402-core`, `services/proxy`, dan `services/settler`.
3. Implementasi penuh domain primitives di `crates/pay402-core`:
   - `MicroUsdc(u64)` dengan checked arithmetic, konversi display USD, dan perhitungan `split_fee(fee_bps)` bebas dust (`fee = amount * bps / 10_000`, `provider = amount - fee`).
   - Struct protokol `pay402-v1` (`PaymentRequiredChallenge`, `Eip3009Authorization`, `PaymentProof`, `PaymentResponseHeader`, `ErrorEnvelope`, `ErrorCode`, `SettlementEvent`).
   - Parser awal payload MCP JSON-RPC untuk mendeteksi metode gratis vs `tools/call` dan menolak JSON-RPC batch array.
   - Unit tests menyeluruh untuk seluruh domain primitives di `pay402-core`.
4. Konfigurasi `pnpm-workspace.yaml` dan direktori placeholder yang rapi untuk `apps/dashboard` dan `packages/sdk-ts`.
5. Infrastruktur lokal via `infra/docker-compose.yml`:
   - **PostgreSQL 16** (dengan healthcheck + database `pay402_dev`).
   - **Redis 7** (dengan AOF aktif dan healthcheck).
   - **Anvil** (`ghcr.io/foundry-rs/foundry:latest`, chain-id `84532` untuk simulasi lokal Base Sepolia).
6. Migrasi database awal `infra/migrations/0001_init.sql` mencakup tabel `accounts`, `paid_routes`, `agent_policies`, `payment_ledger`, `audit_events`, indeks, constraint, dan peran DB terbatas.
7. File operasional: `Makefile`, `.env.example`, `.gitignore` (ketat memblokir secret/key), serta dokumen `docs/prd/STATUS.md`.

### Out-of-Scope (JANGAN Dikerjakan di Fase Ini)

- Penulisan kontrak `PaymentSplitter.sol` (Fase 1).
- Implementasi HTTP reverse proxy penuh, SSRF socket guard, dan EIP-712 RPC verification (Fase 2).
- Implementasi Redis Lua Script firewall dan Client SDK penuh (Fase 3).
- Pembuatan halaman UI Next.js (Fase 4).

---

## 3. Directory Structure Specification

```text
pay402-platform/
├── AGENTS.md
├── Cargo.toml
├── pnpm-workspace.yaml
├── Makefile
├── .env.example
├── .gitignore
├── docs/
│   ├── adr/
│   │   └── 001-tech-stack.md
│   ├── protocol/
│   │   └── pay402-v1.md
│   ├── security/
│   │   └── threat-model.md
│   └── prd/
│       ├── STATUS.md
│       └── PRD-00-INFRASTRUCTURE-FOUNDATION.md
├── contracts/
│   └── .gitkeep
├── crates/
│   └── pay402-core/
│       ├── Cargo.toml
│       └── src/
│           ├── lib.rs
│           ├── money.rs
│           ├── protocol.rs
│           └── mcp.rs
├── services/
│   ├── proxy/
│   │   ├── Cargo.toml
│   │   └── src/
│   │       └── main.rs          # Minimal healthcheck server (/healthz)
│   └── settler/
│       ├── Cargo.toml
│       └── src/
│           └── main.rs          # Minimal startup & config validation skeleton
├── apps/
│   └── dashboard/
│       └── .gitkeep
├── packages/
│   ├── sdk-python/
│   │   └── .gitkeep
│   └── sdk-ts/
│       └── .gitkeep
├── infra/
│   ├── docker-compose.yml
│   ├── docker/
│   │   └── .gitkeep
│   └── migrations/
│       └── 0001_init.sql
└── tests/
    ├── mock-upstream/.gitkeep
    ├── security/.gitkeep
    └── load/.gitkeep
```

---

## 4. Technical Requirements

### 4.1 Cargo Workspace & `pay402-core`

- Root `Cargo.toml` wajib menggunakan `resolver = "2"` dan `[workspace.dependencies]` terpusat untuk: `tokio`, `axum`, `serde`, `serde_json`, `thiserror`, `tracing`, `tracing-subscriber`, `uuid`, `chrono`, `base64`, `sha2`, `hex`.
- **`money.rs`**:
  - `pub struct MicroUsdc(u64);` dengan konstanta `MAX_FEE_BPS: u16 = 500` (5%).
  - Method `checked_add`, `checked_sub`, dan `split_fee(fee_bps: u16) -> Result<(MicroUsdc, MicroUsdc), MoneyError>` yang mengembalikan `(provider_amount, platform_fee)` serta menjamin invariant `provider_amount + platform_fee == self`.
  - Gunakan arithmetic `u128` di internal perhitungan fee agar mustahil terjadi integer overflow.
- **`protocol.rs`**:
  - Struct serializable (`serde`, `camelCase` untuk wire JSON x402): `PaymentRequiredChallenge`, `Eip3009Authorization`, `PaymentProof`, `PaymentResponseHeader`, `ErrorEnvelope`, `ErrorCode`, `SettlementEvent`.
  - Helper encode/decode Base64 standar yang menolak payload melebihi 16 KB (mencegah header memory abuse).
- **`mcp.rs`**:
  - Fungsi `classify_mcp_payload(raw_bytes: &[u8]) -> Result<McpRequestKind, McpParseError>`:
    - Menolak JSON-RPC batch (`Value::Array`) dengan `McpParseError::BatchUnsupported`.
    - Memetakan metode gratis (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `resources/list`, `prompts/list`) ke `McpRequestKind::FreeMethod(String)`.
    - Memetakan `tools/call` (wajib memiliki `params.name` berupa string non-kosong) ke `McpRequestKind::PaidToolCall { tool_name: String }`.
    - Menolak payload JSON invalid atau metode tidak dikenal secara aman.

### 4.2 Database Migration (`infra/migrations/0001_init.sql`)

- Gunakan `gen_random_uuid()` bawaan PostgreSQL 16 dan pastikan seluruh DDL idempoten (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`).
- Wajib mencakup 5 tabel berikut dengan constraint ketat:
  1. `accounts`: `id`, `email` (UNIQUE), `payout_wallet` (CHECK regex EVM `^0x[0-9a-fA-F]{40}$` bila non-null), `created_at`.
  2. `paid_routes`: `id`, `account_id`, `slug`, `protocol` (`'rest'` | `'mcp'`), `upstream_url`, `http_method`, `path_pattern`, `mcp_tool_name`, `price_micro_usdc BIGINT CHECK (>= 0)`, `platform_fee_bps INTEGER CHECK (BETWEEN 0 AND 500)`, `network`, `is_active`, `created_at`, `updated_at`.
  3. `agent_policies`: `id`, `account_id`, `name`, `agent_wallet` (CHECK EVM regex), `policy_api_key_hash` (UNIQUE, SHA-256 hex 64 char), `max_per_call_micro BIGINT CHECK (>= 0)`, `daily_limit_micro BIGINT CHECK (>= max_per_call_micro)`, `max_rpm INTEGER CHECK (> 0)`, `loop_threshold_10s INTEGER CHECK (> 0)`, `allowed_route_slugs TEXT[]`, `is_frozen BOOLEAN DEFAULT FALSE`, `created_at`, `updated_at`.
  4. `payment_ledger`: `id`, `request_id` (UNIQUE), `route_id`, `policy_id`, `payer_wallet`, `payee_wallet`, `nonce` (UNIQUE, `^0x[0-9a-fA-F]{64}$`), `request_hash` (`^0x[0-9a-fA-F]{64}$`), `network`, `amount_micro_usdc BIGINT CHECK (>= 0)`, `fee_micro_usdc BIGINT CHECK (>= 0 AND fee_micro_usdc <= amount_micro_usdc)`, `tx_hash`, `status` (`'challenged'`, `'reserved'`, `'aborted_upstream_fail'`, `'settling'`, `'settled'`, `'settle_failed_retrying'`, `'manual_review'`, `'blocked_firewall'`), `block_reason`, `upstream_status`, `latency_ms`, `created_at`.
  5. `audit_events`: `id`, `account_id`, `actor_type`, `event_type`, `metadata JSONB`, `created_at`.
- Tambahkan indeks komposit untuk query dashboard & audit: `(policy_id, created_at DESC)`, `(route_id, created_at DESC)`, `(status, created_at ASC)`.

### 4.3 Local Infrastructure (`infra/docker-compose.yml`) & `Makefile`

- Seluruh layanan Docker menggunakan named volumes dan healthcheck.
- Bind seluruh port lokal secara aman ke `127.0.0.1` (`127.0.0.1:5432:5432`, `127.0.0.1:6379:6379`, `127.0.0.1:8545:8545`) agar tidak terekspos ke jaringan Wi-Fi/LAN lokal.
- `Makefile` wajib menyediakan target:
  - `make infra-up` — menjalankan Postgres, Redis, Anvil dan menunggu healthy.
  - `make infra-down` — menghentikan container tanpa menghapus data.
  - `make migrate` — mengeksekusi `infra/migrations/0001_init.sql` secara idempoten ke Postgres lokal.
  - `make check` — menjalankan `cargo fmt --all -- --check` dan `cargo clippy --workspace --all-targets -- -D warnings`.
  - `make test` — menjalankan `cargo test --workspace`.

### 4.4 Security & Hygiene Requirements

- `.gitignore` wajib memblokir `.env`, `.env.*` (kecuali `.env.example`), `target/`, `node_modules/`, `broadcast/`, `cache/`, `out/`, `*.pem`, `*.key`.
- `.env.example` hanya berisi nilai dummy lokal untuk development, dengan komentar eksplisit bahwa `RELAYER_PRIVATE_KEY` hanya boleh dibaca oleh `services/settler`.
- `services/proxy/src/main.rs` harus menyertakan endpoint `GET /healthz` yang mengembalikan JSON `{"status":"ok","service":"pay402-proxy"}` tanpa memerlukan private key.

---

## 5. Acceptance Criteria (Definition of Done)

Fase 0 dinyatakan **SELESAI** hanya jika seluruh verifikasi berikut lulus di terminal lokal:

1. `cargo fmt --all -- --check` lulus dengan exit code `0`.
2. `cargo clippy --workspace --all-targets -- -D warnings` lulus dengan 0 warning dan 0 error.
3. `cargo test --workspace` lulus seluruh unit test (termasuk test `MicroUsdc::split_fee`, overflow guard, max fee bps guard, Base64 size cap, dan MCP batch rejection).
4. `make infra-up` berhasil menyalakan PostgreSQL, Redis, dan Anvil (chain-id `84532`) dalam status `healthy` dan terikat ke `127.0.0.1`.
5. `make migrate` berhasil membuat seluruh 5 tabel di PostgreSQL tanpa error dan seluruh CHECK constraint terverifikasi aktif.
6. `docs/prd/STATUS.md` telah diperbarui dengan checklist hasil verifikasi Fase 0.