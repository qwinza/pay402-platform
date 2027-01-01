# PRD-03: Server-Side Atomic Wallet Firewall (Redis Lua) & Dual Client SDK (Python + TypeScript)

- **Phase:** Fase 3 — Agent Budget Firewall (Server & Local) + Developer SDKs
- **Status:** Ready for Implementation
- **Target Stack:** Rust (`services/proxy`), Redis 7 Lua Scripts, PostgreSQL 16, Python 3.11+ (`httpx`, `eth-account`, `pytest`), TypeScript / Node 24 (`viem`, native `fetch`, `vitest`)
- **Depends On:** `AGENTS.md`, `PRD-00-INFRASTRUCTURE-FOUNDATION.md`, `PRD-01-SMART-CONTRACT.md`, `PRD-02-CORE-PROXY-AND-SETTLER.md`

---

## 1. Objective

Membangun lapisan pertahanan finansial berlapis (*defense in depth*) untuk AI Agent otonom:
1. **Server-Side Atomic Wallet Firewall** di `services/proxy` berbasis **Redis Lua Scripts** yang kebal terhadap *TOCTOU race condition*, mendukung *kill-switch* sub-milidetik, *whitelist* rute, *max-per-call*, *sliding-window RPM*, *loop circuit breaker*, serta *rollback* kuota harian yang aman jika *upstream* gagal.
2. **Dual Client SDK** siap pakai di Python (`packages/sdk-python`) dan TypeScript (`packages/sdk-ts`) dengan **Local Wallet Firewall** dan negosiasi HTTP 402 otomatis untuk **REST API** maupun **MCP `tools/call`**.

---

## 2. Scope Boundaries

### In-Scope (WAJIB Dikerjakan)

1. **Migrasi Database Ringan (`infra/migrations/0003_firewall_grants.sql`):**
   - Memastikan role `pay402_proxy` memiliki hak `SELECT` pada `agent_policies` serta `INSERT` pada `audit_events` (tetap tanpa `UPDATE`/`DELETE`).
   - Menambahkan indeks pencarian aktif pada `agent_policies(policy_api_key_hash)` jika belum optimal.
2. **Server-Side Atomic Firewall (`services/proxy/src/firewall.rs` + `services/proxy/src/lua/`):**
   - Lookup kebijakan berdasarkan header `X-AGENT-POLICY-KEY` (hash SHA-256 + perbandingan *constant-time*), serta verifikasi ketat **Wallet Binding** (`policy.agent_wallet == payer_from_ecrecover`).
   - Dua Redis Lua Script tersemat (`include_str!`):
     - `services/proxy/src/lua/reserve_and_check.lua`: eksekusi atomik tunggal untuk *kill-switch*, kunci `nonce` anti-*replay*, *sliding-window RPM* (60 detik), *loop circuit breaker* (10 detik per `request_hash`), dan pemotongan kuota harian (`daily_limit_micro`).
     - `services/proxy/src/lua/rollback_daily_spend.lua`: pengembalian kuota harian secara atomik dan idempoten (berbasis `request_id`, *clamped* minimal 0) jika *upstream* membalas `5xx`/timeout, sambil **tetap menjaga `nonce` terkunci**.
   - Konfigurasi opsional `PAY402_REQUIRE_AGENT_POLICY` (default `false` agar kompatibel dengan klien x402 langsung; bila `true`, semua rute berbayar wajib menyertakan `X-AGENT-POLICY-KEY`).
   - Pencatatan audit *append-only*: setiap pemblokiran firewall (`403` / `429`) wajib mencatat entri di `audit_events` (`event_type = 'firewall_blocked'`) dan bila `nonce` unik tersedia, mencatat status `'blocked_firewall'` beserta `block_reason` di `payment_ledger` (`ON CONFLICT (nonce) DO NOTHING` agar tidak gagal saat *replay*).
   - Penyertaan header `X-FIREWALL-DAILY-REMAINING` pada respons `2xx` saat policy aktif.
3. **Python Client SDK (`packages/sdk-python` — paket `pay402_agent`):**
   - `LocalWalletFirewall`: integer-only (`int` mikro-USDC), `allowed_domains`, `allowed_networks`, `allowed_assets`, `max_per_call_micro`, `session_budget_micro`, `local_loop_threshold_10s`, proteksi konkurensi `asyncio.Lock`, dan *rollback* anggaran sesi otomatis jika server membalas `502`/`504`.
   - `Pay402AgentClient`: wrapper `httpx.AsyncClient` untuk `request`/`get`/`post_json` serta helper khusus **`call_mcp_tool(url, tool_name, arguments)`**.
   - Kriptografi terverifikasi: `compute_request_hash`, `compute_nonce` (wajib cocok vektor Fase 1 `0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`), verifikasi ulang `challenge.nonce == compute_nonce(...)` **sebelum menandatangani**, dan EIP-712 `ReceiveWithAuthorization` via `eth-account`.
   - Unit tests lengkap (`pytest`).
4. **TypeScript Client SDK (`packages/sdk-ts` — paket `@pay402-agent/sdk`):**
   - `LocalWalletFirewall`: strict `bigint` mikro-USDC (dilarang memakai `number` untuk uang), daftar izin domain/network/asset, *max-per-call*, *session budget*, *local loop breaker*, mutex antrean async, dan *rollback* pada `502`/`504`.
   - `Pay402AgentClient`: wrapper native `fetch` + helper **`callMcpTool(url, toolName, args)`** menggunakan `viem` untuk ABI encoding 192-byte, `keccak256`, verifikasi `computeNonce` sebelum signing, dan `signTypedData`.
   - Unit tests lengkap (`vitest` / Node test runner) dan `tsc --noEmit` strict mode.
5. **Suite Uji Integrasi & Serangan Concurrency (`make e2e-phase3`):**
   - Pengujian *end-to-end* terotomasi yang membuktikan kerja sama Python SDK, TypeScript SDK, Server Firewall Redis Lua, Proxy, Settler, PostgreSQL, dan Anvil pada 8 skenario wajib (termasuk uji **20 request paralel** pada batas kuota harian untuk membuktikan nol *race condition*).
6. **Pembaruan Operasional:** Target `Makefile` (`sdk-python-test`, `sdk-ts-test`, `e2e-phase3`) dan pembaruan `docs/prd/STATUS.md`.

### Out-of-Scope (JANGAN Dikerjakan di Fase Ini)

- Pembangunan Dashboard Next.js dan Control Plane REST API untuk manajemen policy/rute — **Fase 4**.
- Load testing k6 skala besar dan penetration test otomatis penuh — **Fase 5**.
- Deployment Base Mainnet, KMS produksi, dan container hardening — **Fase 6**.

---

## 3. Directory & File Additions

```text
pay402-platform/
├── infra/
│   └── migrations/
│       └── 0003_firewall_grants.sql
├── services/
│   └── proxy/
│       └── src/
│           ├── firewall.rs                 # BARU: Policy loader, constant-time key check, Lua runner
│           └── lua/
│               ├── reserve_and_check.lua   # BARU: Atomic kill-switch + nonce + RPM + loop + daily cap
│               └── rollback_daily_spend.lua # BARU: Atomic idempotent rollback kuota saat upstream 5xx
├── packages/
│   ├── sdk-python/
│   │   ├── pyproject.toml
│   │   ├── src/
│   │   │   └── pay402_agent/
│   │   │       ├── __init__.py
│   │   │       ├── crypto.py               # compute_request_hash, compute_nonce, EIP-712 signer
│   │   │       ├── errors.py               # LocalFirewallError, GatewayBlockedError, ProtocolError
│   │   │       ├── firewall.py             # LocalWalletFirewall (int micro-USDC + asyncio.Lock)
│   │   │       └── client.py               # Pay402AgentClient (REST + call_mcp_tool)
│   │   └── tests/
│   │       ├── test_crypto.py
│   │       ├── test_firewall.py
│   │       └── test_client.py
│   └── sdk-ts/
│       ├── package.json
│       ├── tsconfig.json
│       ├── src/
│       │   ├── index.ts
│       │   ├── crypto.ts                   # viem ABI 192-byte computeNonce + EIP-712 signTypedData
│       │   ├── errors.ts
│       │   ├── firewall.ts                 # LocalWalletFirewall (strict bigint micro-USDC)
│       │   └── client.ts                   # Pay402AgentClient (fetch + callMcpTool)
│       └── test/
│           ├── crypto.test.ts
│           ├── firewall.test.ts
│           └── client.test.ts
└── tests/
    └── scripts/
        └── e2e-phase3.sh                   # BARU: Orchestrator 8 skenario E2E + concurrency race test
```

---

## 4. Technical & Security Requirements

### 4.1 Server-Side Firewall Policy Enforcement (`services/proxy/src/firewall.rs`)

#### Urutan Validasi Saat `X-AGENT-POLICY-KEY` Diterima (Atau Saat `REQUIRE_AGENT_POLICY=true`)
1. Hitung `SHA-256` hex lowercase dari nilai header `X-AGENT-POLICY-KEY`. **DILARANG** mencatat nilai mentah header ke log maupun error message.
2. Cari policy di tabel `agent_policies` berdasarkan `policy_api_key_hash`. Bandingkan hash menggunakan perbandingan *constant-time* (`subtle` atau XOR konstan). Jika tidak ditemukan -> balas `403` (`FIREWALL_POLICY_BLOCKED`, reason `INVALID_POLICY_KEY`).
3. **Wallet Binding Check:** Bandingkan `policy.agent_wallet` (case-insensitive) dengan `payer` hasil `ecrecover` tanda tangan EIP-3009. Jika berbeda -> balas `403` (`FIREWALL_POLICY_BLOCKED`, reason `WALLET_BINDING_MISMATCH`).
4. **Static Policy Checks (sebelum Redis Lua):**
   - Jika `policy.is_frozen == true` -> balas `403` (`FIREWALL_POLICY_BLOCKED`, reason `KILL_SWITCH_ACTIVE`).
   - Jika `!policy.allowed_route_slugs.is_empty()` dan `slug` tidak ada di daftar -> balas `403` (`FIREWALL_POLICY_BLOCKED`, reason `ROUTE_NOT_WHITELISTED`).
   - Jika `price_micro_usdc > policy.max_per_call_micro` -> balas `403` (`FIREWALL_POLICY_BLOCKED`, reason `MAX_PER_CALL_EXCEEDED`).
5. **Atomic Redis Lua Check & Reserve (`reserve_and_check.lua`):**
   - **KEYS:**
     - `KEYS[1]`: `fw:frozen:{policy_id}`
     - `KEYS[2]`: `nonce:{nonce_hex}`
     - `KEYS[3]`: `fw:rpm:{policy_id}`
     - `KEYS[4]`: `fw:loop:{policy_id}:{request_hash}`
     - `KEYS[5]`: `fw:daily:{policy_id}:{YYYY-MM-DD}`
   - **ARGV:**
     - `ARGV[1]`: `payer_address`
     - `ARGV[2]`: `price_micro_usdc` (integer string)
     - `ARGV[3]`: `daily_limit_micro` (integer string)
     - `ARGV[4]`: `max_rpm` (integer)
     - `ARGV[5]`: `loop_threshold_10s` (integer)
     - `ARGV[6]`: `now_ms` (epoch milliseconds)
     - `ARGV[7]`: `request_id` (anggota unik ZSET agar tidak tertimpa saat timestamp ms sama)
     - `ARGV[8]`: `nonce_ttl_secs` (`300`)
   - **Logika Atomik Wajib (Read-All-Checks-First, Mutate-Only-If-All-Pass):**
     1. Jika `redis.call('GET', KEYS[1]) == '1'` -> return `{-1, 'KILL_SWITCH_ACTIVE'}`.
     2. Jika `redis.call('EXISTS', KEYS[2]) == 1` -> return `{-2, 'NONCE_REPLAY_DETECTED'}`.
     3. Bersihkan member ZSET `KEYS[3]` dengan skor `<= now_ms - 60000`; jika `ZCARD >= max_rpm` -> return `{-3, 'RPM_LIMIT_EXCEEDED'}`.
     4. Bersihkan member ZSET `KEYS[4]` dengan skor `<= now_ms - 10000`; jika `ZCARD >= loop_threshold_10s` -> return `{-4, 'LOOP_DETECTED'}`.
     5. Baca `current_daily = tonumber(redis.call('GET', KEYS[5]) or '0')`; jika `current_daily + price > daily_limit` -> return `{-5, 'DAILY_LIMIT_EXCEEDED'}`.
     6. **Commit Atomik (hanya jika 1–5 seluruhnya lolos):**
        - `SET KEYS[2] payer EX nonce_ttl_secs`
        - `ZADD KEYS[3] now_ms request_id` + `EXPIRE KEYS[3] 120`
        - `ZADD KEYS[4] now_ms request_id` + `EXPIRE KEYS[4] 20`
        - `new_daily = INCRBY KEYS[5] price` + `EXPIRE KEYS[5] 90000`
        - Return `{1, tostring(daily_limit - new_daily)}`.
   - **Pemetaan Error HTTP:**
     - `KILL_SWITCH_ACTIVE` / `DAILY_LIMIT_EXCEEDED` / `MAX_PER_CALL_EXCEEDED` / `ROUTE_NOT_WHITELISTED` -> `403` (`FIREWALL_POLICY_BLOCKED`).
     - `NONCE_REPLAY_DETECTED` -> `409` (`NONCE_REPLAY_DETECTED`).
     - `RPM_LIMIT_EXCEEDED` / `LOOP_DETECTED` -> `429` (`FIREWALL_LOOP_DETECTED` atau `FIREWALL_RPM_EXCEEDED` — tambahkan varian `ErrorCode` yang rapi di `pay402-core`).
6. **Atomic Rollback on Upstream Failure (`rollback_daily_spend.lua`):**
   - Dipanggil ketika *upstream* gagal (`5xx` atau timeout) dan kuota sudah dipotong oleh `reserve_and_check.lua`.
   - Gunakan guard key `fw:rolledback:{request_id}` (`SET ... NX EX 3600`) agar rollback pasti **idempoten** (maksimal sekali per `request_id`).
   - Kurangi `fw:daily:{policy_id}:{YYYY-MM-DD}` dengan `price` (jika hasil negatif, set ke `0`).
   - **JANGAN** menghapus `nonce:{nonce_hex}` agar bukti bayar dari panggilan yang gagal tidak bisa dipakai ulang.
7. **Fail Closed:** Jika Redis error saat menjalankan script Lua, langsung tolak dengan `503 Service Unavailable`, jangan pernah meloloskan request.

### 4.2 Local Wallet Firewall & Client SDK Specifications (Python & TypeScript)

Kedua SDK (`pay402_agent` dan `@pay402-agent/sdk`) harus menerapkan kontrak keamanan yang setara:

1. **Zero Floating-Point:**
   - Python: seluruh parameter dan penghitungan nominal uang wajib `int` (tolak `float` atau `bool` dengan `TypeError`/`ValueError`).
   - TypeScript: seluruh parameter dan penghitungan nominal uang wajib `bigint` (dilarang menerima `number`).
2. **Pre-Signing Challenge Verification (Anti-Rogue Gateway):**
   Sebelum menandatangani pesan EIP-712, SDK wajib memverifikasi:
   - Hostname URL ada di `allowed_domains` (default non-empty allowlist; jika kosong, wajib eksplisit `allow_any_domain=True` agar fail-safe).
   - `challenge.network` ada di `allowed_networks` dan `challenge.asset` (case-insensitive) ada di `allowed_assets`.
   - `challenge.feeBps <= 500`.
   - `challenge.requestHash == local_compute_request_hash(method, path, mcp_tool, body)`.
   - `challenge.nonce == local_compute_nonce(chain_id, pay_to_splitter, provider, fee_bps, request_hash, salt)`.
   - `expiresAt` berada dalam jendela wajar (`now < expiresAt <= now + 120`).
   Jika salah satu gagal, SDK **membuang `LocalFirewallError` / `ProtocolVerificationError` sebelum menyentuh private key**.
3. **Local Budget & Loop Protection:**
   - Cek `amount <= max_per_call_micro`, `spent_micro + amount <= session_budget_micro`, dan `local_loop_threshold_10s` (sliding window 10 detik untuk `(url, request_hash)`) di bawah `asyncio.Lock` (Python) / async mutex (TS).
   - Jika request berbayar mengembalikan `502` atau `504` (upstream fail, tidak ditagih oleh proxy), SDK otomatis melakukan *rollback* `spent_micro -= amount`.
4. **Secret Redaction:**
   - `__repr__` / `__str__` (Python) dan `toJSON` / `util.inspect.custom` (TypeScript) pada instance client WAJIB meredaksi `private_key` dan `policy_key` (tampilkan hanya alamat publik wallet `0x...`).
5. **MCP Helper:**
   - `call_mcp_tool(url, tool_name, arguments)` (Python) dan `callMcpTool(url, toolName, args)` (TS) otomatis membentuk payload JSON-RPC 2.0 `{"jsonrpc":"2.0","id":...,"method":"tools/call","params":{"name":tool_name,"arguments":arguments}}` dan menegosiasikan HTTP 402 secara transparan.

### 4.3 Security & Audit Trail Hygiene

- Setiap event pemblokiran di server firewall mencatat JSON metadata aman ke `audit_events` (`policy_id`, `route_slug`, `reason`, `request_id`, `payer_wallet`, `amount_micro_usdc`) **tanpa** pernah menyimpan nilai mentah `X-AGENT-POLICY-KEY` atau `X-PAYMENT`.
- Pastikan regresi Fase 2 tetap 100% hijau: klien x402 tanpa `X-AGENT-POLICY-KEY` tetap berjalan normal saat `PAY402_REQUIRE_AGENT_POLICY=false`.

---

## 5. Acceptance Criteria (Definition of Done)

Fase 3 dinyatakan **SELESAI** hanya jika seluruh verifikasi berikut lulus di terminal lokal:

1. **Rust Quality & Unit Tests (`make check && make test`):**
   - `cargo fmt --all -- --check` dan `cargo clippy --workspace --all-targets -- -D warnings` lulus 0 error, 0 warning.
   - Seluruh unit test Rust (termasuk unit test Lua firewall & constant-time key verification) lulus 100%.
2. **Python SDK Tests (`make sdk-python-test`):**
   - `pytest` lulus 100% mencakup: verifikasi vektor `compute_nonce` Fase 1 (`0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`), penolakan `float`/`bool`, domain/asset/network allowlist, deteksi *rogue gateway* (`nonce` atau `requestHash` tidak cocok -> abort sebelum signing), *session budget cap* + *rollback*, *local loop breaker*, dan redaksi `private_key` pada `repr()`.
3. **TypeScript SDK Tests (`make sdk-ts-test`):**
   - `tsc --noEmit` (strict mode) dan seluruh unit test (`vitest` / Node test runner) lulus 100% mencakup seluruh skenario paritas yang sama dengan Python SDK (dengan strict `bigint`).
4. **Database Migrations (`make infra-up && make migrate && make migrate`):**
   - Idempoten 2x; `pay402_proxy` terverifikasi memiliki `SELECT` pada `agent_policies` dan `INSERT` pada `audit_events` tanpa `UPDATE`/`DELETE`.
5. **E2E + Concurrency Attack Verification (`make e2e-phase3`):**
   Lulus 100% untuk seluruh **8 skenario wajib** terhadap Postgres + Redis + Anvil + Proxy + Settler + Mock Upstream:
   - **Skenario 1 (Python SDK REST + MCP `call_mcp_tool`):** Berhasil negosiasi 402, menerima `X-FIREWALL-DAILY-REMAINING`, dan settled di Anvil.
   - **Skenario 2 (TypeScript SDK REST + MCP `callMcpTool`):** Berhasil negosiasi 402, menerima `X-FIREWALL-DAILY-REMAINING`, dan settled di Anvil dengan saldo mikro-USDC eksak.
   - **Skenario 3 (Atomic Concurrency / TOCTOU Race Test):** Policy `daily_limit = 2_000_000`, tarif `1_000_000`. Kirim **20 request paralel bersamaan** dengan nonce unik yang valid -> **TEPAT 2 lulus (`200 OK`)** dan **18 ditolak (`403 FIREWALL_POLICY_BLOCKED`)**, nilai harian di Redis tepat `2_000_000`, nol *overspend*.
   - **Skenario 4 (Loop Circuit Breaker):** `loop_threshold_10s = 3`, kirim 4 panggilan identik beruntun -> panggilan ke-4 ditolak `429 FIREWALL_LOOP_DETECTED`.
   - **Skenario 5 (Instant Kill-Switch):** Set `fw:frozen:{policy_id} = "1"` di Redis -> panggilan berikutnya langsung ditolak `403 FIREWALL_POLICY_BLOCKED` (`KILL_SWITCH_ACTIVE`).
   - **Skenario 6 (Upstream 500 Rollback + Nonce Tetap Terkunci):** Panggilan ke endpoint gagal `500` dibalas `502`, kuota harian di Redis kembali ke nilai sebelumnya (tidak terpotong), saldo USDC payer tetap, dan *replay* nonce yang sama tetap ditolak `409 NONCE_REPLAY_DETECTED`.
   - **Skenario 7 (Local Firewall Defense):** SDK dengan `max_per_call_micro` di bawah harga rute langsung menolak secara lokal sebelum signing (0 request retry ke proxy).
   - **Skenario 8 (Wallet Binding, Whitelist & Audit Log):** Policy key salah, *wallet* penanda tangan tidak cocok `agent_wallet`, atau rute di luar `allowed_route_slugs` ditolak `403`, dan seluruh pemblokiran tercatat rapi di `audit_events` tanpa kebocoran kunci mentah.
6. **Regresi & Audit Isolasi:** `make e2e-phase2`, `make contracts-test`, grep nol `RELAYER_PRIVATE_KEY` di `services/proxy/`, nol float uang di Rust/Python/TS, dan nol proses background tertinggal.
7. `docs/prd/STATUS.md` diperbarui dengan status Fase 3 `DONE` beserta ringkasan hasil seluruh verifikasi.