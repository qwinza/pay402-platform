# PRD-04: Control Plane API, Multi-Tenant RBAC, Instant Kill-Switch & Next.js Dashboard

- **Phase:** Fase 4 — Control Plane API & Web Dashboard (Provider Portal + Agent Firewall Console)
- **Status:** Ready for Implementation
- **Target Stack:** Next.js 15+ (App Router), React 19, TypeScript (strict), Tailwind CSS, PostgreSQL 16 (`pg`), Redis 7 (`ioredis`), Node.js `crypto.scrypt`
- **Depends On:** `AGENTS.md`, `PRD-00-INFRASTRUCTURE-FOUNDATION.md`, `PRD-01-SMART-CONTRACT.md`, `PRD-02-CORE-PROXY-AND-SETTLER.md`, `PRD-03-WALLET-FIREWALL-AND-SDK.md`

---

## 1. Objective

Membangun aplikasi web **Control Plane & Dashboard** (`apps/dashboard`) yang aman dan siap produksi bagi dua peran pengguna dalam satu platform:
1. **Penyedia API / MCP (Sudut A):** Mendaftarkan dan mengelola rute berbayar (`paid_routes`), mengatur alamat `payout_wallet`, menyalin URL gateway siap pakai, serta memantau pendapatan dan status *settlement* *on-chain*.
2. **Operator AI Agent (Sudut B):** Membuat dan merotasi `agent_policies` (dengan *one-time API key reveal*), memantau pemakaian kuota harian *real-time* dari Redis, mengaktifkan **Instant Kill-Switch** (sinkron kurang dari 1 ms ke `services/proxy`), serta mengaudit log transaksi dan pemblokiran firewall.

---

## 2. Scope Boundaries

### In-Scope (WAJIB Dikerjakan)

1. **Migrasi Database `infra/migrations/0004_control_plane_auth.sql`:**
   - Menambahkan kolom `password_hash TEXT` dan `updated_at TIMESTAMPTZ` pada tabel `accounts` (idempoten).
   - Membuat tabel `sessions` (`id`, `account_id`, `token_hash` UNIQUE SHA-256, `expires_at`, `revoked_at`, `created_at`).
   - Menegakkan hak akses *least-privilege* untuk role `pay402_dashboard`:
     - `accounts`: `SELECT, INSERT, UPDATE` (tanpa `DELETE`).
     - `sessions`: `SELECT, INSERT, UPDATE, DELETE`.
     - `paid_routes` & `agent_policies`: `SELECT, INSERT, UPDATE` (tanpa `DELETE` agar integritas FK ledger terjaga).
     - `payment_ledger`, `settlement_events`, `v_payment_ledger_latest`: murni **`SELECT` ONLY** (dilarang `INSERT`/`UPDATE`/`DELETE`).
     - `audit_events`: **`SELECT, INSERT` ONLY** (append-only audit trail).
2. **Fondasi Keamanan Control Plane (`apps/dashboard/src/lib/`):**
   - `money.ts`: konversi integer-only string USD <-> `bigint` mikro-USDC (`parseUsdToMicroUsdc`, `formatMicroUsdcToUsd`) menggunakan pemrosesan string murni (**NOL `parseFloat` / `Number` untuk uang**).
   - `auth.ts`: hashing password via Node built-in `crypto.scrypt` (`salt` acak 16-byte + `crypto.timingSafeEqual`), manajemen sesi berbasis token acak 32-byte (`HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` di produksi) yang disimpan sebagai hash SHA-256 di `sessions`.
   - `csrf.ts`: verifikasi `Origin` / `Host` pada seluruh mutasi `/api/*` (`POST`, `PATCH`, `PUT`, `DELETE`).
   - `rate-limit.ts`: Redis sliding-window rate limiter untuk endpoint autentikasi (`/api/auth/login`, `/api/auth/register`) guna mencegah *brute-force*.
   - `validation.ts`: validasi skema input ketat (alamat EVM `^0x[0-9a-fA-F]{40}$`, `slug`, `fee_bps` 0..500, `daily_limit >= max_per_call`, pre-validasi anti-SSRF pada `upstream_url`).
   - `db.ts` & `redis.ts`: koneksi pool PostgreSQL menggunakan role `pay402_dashboard` dan klien Redis untuk sinkronisasi *kill-switch* (`fw:frozen:{policy_id}`) serta pembacaan saldo harian *real-time* (`fw:daily:{policy_id}:{YYYY-MM-DD}`).
3. **Control Plane REST API (`apps/dashboard/src/app/api/`):**
   - Auth & Account:
     - `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
     - `PATCH /api/account/payout-wallet` (wajib verifikasi `current_password` + catat `audit_events`)
   - Provider Routes (Sudut A):
     - `GET /api/routes`, `POST /api/routes`, `PATCH /api/routes/[id]`
   - Agent Firewall Policies (Sudut B):
     - `GET /api/policies` (diperkaya `daily_spent_micro` & `daily_remaining_micro` live dari Redis, tanpa pernah mengembalikan key mentah)
     - `POST /api/policies` (generate `agp_live_<64_hex>`, simpan hanya hash SHA-256, kembalikan `policy_api_key` sekali saja)
     - `PATCH /api/policies/[id]`
     - `POST /api/policies/[id]/freeze` (toggle `is_frozen` di PostgreSQL + `SET`/`DEL` `fw:frozen:{id}` di Redis + catat `audit_events`)
     - `POST /api/policies/[id]/rotate-key` (ganti `policy_api_key_hash` + kembalikan key baru sekali saja + catat `audit_events`)
   - Observability & Audit:
     - `GET /api/overview` (KPI agregat berbasis `BIGINT` SQL: gross volume, provider revenue, platform fee, settled count, blocked count, active routes, active/frozen policies)
     - `GET /api/ledger` (membaca `v_payment_ledger_latest` ter-scope ketat ke *tenant* aktif, mendukung filter `status` & pagination)
     - `GET /api/audit` (membaca `audit_events` milik *tenant* aktif, urut terbaru)
     - `GET /api/healthz` (status kesehatan DB & Redis tanpa membocorkan kredensial)
4. **Web UI Dashboard (`apps/dashboard/src/app/`):**
   - Antarmuka bersih, responsif, dan fungsional dengan 5 halaman terfokus:
     1. `/login` & `/register` — Autentikasi akun.
     2. `/` — Ringkasan KPI, ringkasan status *agent firewall*, dan transaksi terbaru.
     3. `/routes` — Manajemen REST & MCP Paid Routes (tambah/edit/aktif-nonaktif, tombol salin Gateway URL, pengaturan `payout_wallet` dengan konfirmasi kata sandi).
     4. `/firewall` — Manajemen Agent Policies (indikator progres kuota harian *real-time*, modal *one-time key reveal*, tombol rotasi key, dan tombol **Instant Kill-Switch** dengan status visual jelas).
     5. `/ledger` — Tabel Payment Ledger (status *settlement*, `tx_hash`, `block_reason`, latensi) dan tab Audit Trail.
5. **Pengujian & Verifikasi Otomatis:**
   - Unit tests (`apps/dashboard/test/`): konversi `money.ts` zero-float, `scrypt` hashing/verify, validasi CSRF origin, validasi anti-SSRF URL, dan pembangkitan + hashing key `agp_live_`.
   - Suite E2E penuh (`make e2e-phase4` / `tests/scripts/e2e-phase4.sh`) yang menguji alur hidup antara Dashboard, PostgreSQL, Redis, Anvil, Proxy, Settler, dan Client SDK (termasuk uji isolasi lintas-tenant anti-IDOR, *Instant Kill-Switch*, dan *key rotation*).
6. **Pembaruan Operasional:** Target `Makefile` (`dashboard-check`, `dashboard-test`, `dashboard-build`, `e2e-phase4`), pembaruan `.env.example`, dan pembaruan `docs/prd/STATUS.md`.

### Out-of-Scope (JANGAN Dikerjakan di Fase Ini)

- Load testing k6 skala besar dan penetration test otomatis penuh — **Fase 5**.
- Dockerfile produksi *hardened* (distroless/non-root), CI/CD GitHub Actions, KMS relayer produksi, dan deploy Base Mainnet — **Fase 6**.
- OAuth eksternal pihak ketiga (Google/GitHub login) atau sistem billing kartu kredit — tidak dibutuhkan di MVP; autentikasi *email + password* ter-hash `scrypt` dan sesi DB sudah mencukupi dan *self-contained*.

---

## 3. Directory Structure (`apps/dashboard/`)

```text
apps/dashboard/
├── package.json
├── package-lock.json
├── next.config.ts
├── tsconfig.json
├── postcss.config.mjs
├── src/
│   ├── lib/
│   │   ├── config.ts          # Env config (DILARANG memuat RELAYER_PRIVATE_KEY)
│   │   ├── db.ts              # PostgreSQL pool (role pay402_dashboard)
│   │   ├── redis.ts           # Redis client untuk kill-switch & daily spend
│   │   ├── money.ts           # Zero-float USD string <-> bigint mikro-USDC
│   │   ├── auth.ts            # scrypt password hash, session token, cookie helper
│   │   ├── csrf.ts            # Origin/Host check untuk semua mutasi API
│   │   ├── rate-limit.ts      # Redis sliding-window rate limiter auth endpoints
│   │   ├── validation.ts      # Input validation + SSRF URL pre-check
│   │   └── policy-keys.ts     # Generator agp_live_* & SHA-256 hash
│   ├── components/
│   │   ├── AppShell.tsx       # Navigasi sidebar/topbar & tombol logout
│   │   └── StatusBadge.tsx    # Badge status ledger, settlement, dan kill-switch
│   └── app/
│       ├── layout.tsx
│       ├── globals.css
│       ├── login/page.tsx
│       ├── register/page.tsx
│       ├── page.tsx           # Overview KPI + Recent Activity
│       ├── routes/page.tsx    # Sudut A: Paid REST & MCP Routes + Payout Wallet
│       ├── firewall/page.tsx  # Sudut B: Agent Policies + Instant Kill-Switch
│       ├── ledger/page.tsx    # Payment Ledger + Audit Trail
│       └── api/
│           ├── healthz/route.ts
│           ├── auth/
│           │   ├── register/route.ts
│           │   ├── login/route.ts
│           │   ├── logout/route.ts
│           │   └── me/route.ts
│           ├── account/
│           │   └── payout-wallet/route.ts
│           ├── routes/
│           │   ├── route.ts
│           │   └── [id]/route.ts
│           ├── policies/
│           │   ├── route.ts
│           │   ├── [id]/route.ts
│           │   ├── [id]/freeze/route.ts
│           │   └── [id]/rotate-key/route.ts
│           ├── overview/route.ts
│           ├── ledger/route.ts
│           └── audit/route.ts
└── test/
    ├── money.test.ts
    ├── auth.test.ts
    ├── security.test.ts
    └── validation.test.ts
```

---

## 4. Technical & Security Requirements

### 4.1 Database Migration (`infra/migrations/0004_control_plane_auth.sql`)

- Wajib 100% idempoten (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`).
- Skema tambahan:
  - `accounts`: `password_hash TEXT`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
  - `sessions`:
    - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
    - `account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE`
    - `token_hash VARCHAR(64) UNIQUE NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$')`
    - `expires_at TIMESTAMPTZ NOT NULL`
    - `revoked_at TIMESTAMPTZ`
    - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
  - Indeks: `idx_sessions_account_active ON sessions (account_id, expires_at DESC) WHERE revoked_at IS NULL`.
- Penegakan *least privilege* untuk `pay402_dashboard`:
  - `REVOKE ALL ON TABLE payment_ledger, settlement_events, v_payment_ledger_latest FROM pay402_dashboard;`
  - `GRANT SELECT ON TABLE payment_ledger, settlement_events, v_payment_ledger_latest TO pay402_dashboard;`
  - `REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_events FROM pay402_dashboard;`
  - `GRANT SELECT, INSERT ON TABLE audit_events TO pay402_dashboard;`
  - `GRANT SELECT, INSERT, UPDATE ON TABLE accounts, paid_routes, agent_policies TO pay402_dashboard;`
  - `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sessions TO pay402_dashboard;`

### 4.2 Multi-Tenant Isolation (Anti-IDOR)

- Setiap API route terproteksi wajib memanggil helper `requireSession(request)` yang memvalidasi cookie `pay402_session` terhadap tabel `sessions` (`revoked_at IS NULL AND expires_at > NOW()`).
- Semua query baca dan ubah WAJIB menyaring berdasarkan `account_id = session.accountId`:
  - `GET/PATCH /api/routes/[id]`: `WHERE id = $1 AND account_id = $2`. Jika 0 baris -> balas `404 Not Found`.
  - `GET/PATCH /api/policies/[id]`, `/freeze`, `/rotate-key`: `WHERE id = $1 AND account_id = $2`. Jika 0 baris -> balas `404 Not Found`.
  - `GET /api/ledger`: hanya baris `v_payment_ledger_latest` di mana `route_id` milik `paid_routes` akun tersebut **ATAU** `policy_id` milik `agent_policies` akun tersebut.
  - `GET /api/audit`: hanya baris `audit_events` di mana `account_id = $1` **ATAU** (`metadata->>'policy_id'` milik `agent_policies` akun tersebut).
- Dilarang mengembalikan `password_hash` atau `policy_api_key_hash` dalam respons JSON mana pun.

### 4.3 Instant Kill-Switch Consistency (PostgreSQL + Redis)

- Endpoint `POST /api/policies/[id]/freeze` menerima `{ "frozen": boolean }`:
  1. Verifikasi kepemilikan `id` & `account_id` lalu jalankan `UPDATE agent_policies SET is_frozen = $1, updated_at = NOW() WHERE id = $2 AND account_id = $3`.
  2. Sinkronisasi Redis langsung:
     - Jika `frozen === true`: `SET fw:frozen:{policy_id} "1"` (tanpa TTL agar tetap beku sampai secara eksplisit dibuka kembali).
     - Jika `frozen === false`: `DEL fw:frozen:{policy_id}`.
  3. **Fail-Safe pada Redis Error:** Jika `frozen === true` tetapi operasi Redis gagal, kembalikan `503 Service Unavailable` agar operator tahu kill-switch instan belum aktif di data plane (jangan menipu UI dengan respons `200 OK`).
  4. Insert ke `audit_events` (`event_type = 'policy_frozen'` atau `'policy_unfrozen'`, `actor_type = 'dashboard_user'`).

### 4.4 Zero-Float Money Handling & Header Security

- Di seluruh `apps/dashboard/src/`, dilarang menggunakan `parseFloat`, `Number(amount)` untuk konversi pecahan uang, atau tipe `number` untuk perhitungan finansial.
- `money.ts` wajib mengubah string seperti `"0.005"` atau `"12.345678"` ke `bigint` mikro-USDC (`5000n`, `12345678n`) lewat pemisahan karakter desimal (`.`), menolak lebih dari 6 digit desimal, nilai negatif, eksponen (`1e-5`), atau input non-numerik.
- Di `next.config.ts`, pasang security response headers dasar: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`.
- Pastikan `apps/dashboard/` memiliki **0 referensi** ke `RELAYER_PRIVATE_KEY` dan **0 secret hardcoded**.

---

## 5. Acceptance Criteria (Definition of Done)

Fase 4 dinyatakan **SELESAI** hanya jika seluruh verifikasi berikut lulus di terminal lokal:

1. **Dashboard Typecheck, Lint, Unit Tests & Production Build (`make dashboard-check && make dashboard-test && make dashboard-build`):**
   - `tsc --noEmit` (strict mode) lulus dengan 0 error.
   - Unit tests (`vitest`) lulus 100% mencakup `money.ts` (zero-float parsing/formatting + edge cases), `auth.ts` (`scrypt` + timing-safe + session token hash), `csrf.ts` (tolak cross-origin, izinkan same-origin), `validation.ts` (EVM regex, `fee_bps <= 500`, SSRF IP blocker), dan `policy-keys.ts` (`agp_live_` format + SHA-256).
   - `next build` lulus bersih tanpa error.
2. **Database Migration (`make infra-up && make migrate && make migrate`):**
   - Idempoten 2x; tabel `sessions` dan kolom `accounts.password_hash` aktif; verifikasi grants `pay402_dashboard` pada `payment_ledger` & `settlement_events` murni `SELECT`, serta `audit_events` murni `SELECT, INSERT` (nol `UPDATE`/`DELETE`).
3. **E2E Control Plane + Live Data Plane Integration (`make e2e-phase4`):**
   Lulus 100% seluruh **7 skenario wajib** terhadap PostgreSQL + Redis + Anvil + Proxy + Settler + Mock Upstream + Dashboard (production/dev server):
   - **Skenario 1 (Auth & Re-Auth Payout Wallet):** Register Tenant A & Tenant B; login mengembalikan cookie `HttpOnly`; update `payout_wallet` dengan password salah ditolak `401`, dengan password benar sukses `200` dan tercatat `payout_wallet_updated` di `audit_events`.
   - **Skenario 2 (Provider Route + Policy One-Time Key):** Tenant A membuat rute MCP berbayar + membuat Agent Policy via Dashboard API -> menerima key `agp_live_...` sekali; verifikasi `GET /api/policies` tidak pernah menampilkan key mentah maupun hash.
   - **Skenario 3 (Cross-Tenant Anti-IDOR):** Tenant B mencoba membaca/mengubah/membekukan rute, policy, ledger, maupun audit milik Tenant A -> seluruhnya ditolak `404` (atau data kosong untuk list endpoints).
   - **Skenario 4 (Dashboard-Configured Live Payment & Ledger Visibility):** AI Agent memakai key dari Skenario 2 untuk memanggil rute MCP lewat `services/proxy` -> `200 OK`, ter-*settle* di Anvil, muncul di `GET /api/ledger` Tenant A dengan status `settled` + `tx_hash` valid, dan `GET /api/policies` menampilkan `daily_spent_micro` live dari Redis.
   - **Skenario 5 (Instant Kill-Switch End-to-End):** Tenant A memanggil `POST /api/policies/{id}/freeze` (`{"frozen":true}`) -> Redis `fw:frozen:{id} == "1"` -> panggilan agen berikutnya langsung ditolak `services/proxy` dengan `403 FIREWALL_POLICY_BLOCKED` (`KILL_SWITCH_ACTIVE`) -> Tenant A memanggil `{"frozen":false}` -> panggilan agen kembali `200 OK`.
   - **Skenario 6 (Policy Key Rotation):** Tenant A memanggil `POST /api/policies/{id}/rotate-key` -> key lama langsung ditolak `403` oleh `services/proxy`, key baru langsung lolos `200 OK`.
   - **Skenario 7 (CSRF, Rate Limit & Zero-Leak Audit):** Request mutasi dengan header `Origin` asing ditolak `403`; percobaan login salah berulang terkena `429`; seluruh event keamanan tercatat di `audit_events` dengan 0 kebocoran password hash maupun key `agp_live_` mentah.
4. **Regresi & Audit Keamanan:**
   - `make check && make test`, `make sdk-python-test`, `make sdk-ts-test`, `make contracts-test`, `make e2e-phase2`, dan `make e2e-phase3` seluruhnya tetap lulus 100%.
   - Audit isolasi & zero-float: 0 referensi `RELAYER_PRIVATE_KEY` di `services/proxy/` dan `apps/dashboard/`; 0 `parseFloat` / float uang di `apps/dashboard/src/`, `crates/`, `services/`, `packages/`; 0 proses background tertinggal.
5. `docs/prd/STATUS.md` diperbarui dengan status Fase 4 `DONE` lengkap dengan ringkasan hasil seluruh verifikasi.