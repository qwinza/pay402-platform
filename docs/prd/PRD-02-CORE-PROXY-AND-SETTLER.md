# PRD-02: Core Reverse Proxy (REST & MCP), SSRF Guard, EIP-3009 Verification & Isolated Settler Worker

- **Phase:** Fase 2 — Core Data Plane, Cryptographic Verification & On-Chain Settlement Pipeline
- **Status:** Ready for Implementation
- **Target Stack:** Rust (`axum`, `tokio`, `reqwest`, `tower-http`, `alloy`, `sqlx`, `redis`), PostgreSQL 16, Redis 7 Streams, Local Anvil (`chainId: 84532`)
- **Depends On:** `AGENTS.md`, `PRD-00-INFRASTRUCTURE-FOUNDATION.md`, `PRD-01-SMART-CONTRACT.md`, `docs/protocol/pay402-v1.md`

---

## 1. Objective

Membangun jalur *end-to-end* pembayaran otonom berbasis **HTTP 402 (`pay402-v1`)** untuk **REST API** dan **MCP Server** menggunakan `services/proxy` (tanpa akses kunci relayer), dilindungi oleh **SSRF DNS/IP Guard**, verifikasi tanda tangan **EIP-712 / EIP-3009** yang cocok 100% bit-per-bit dengan `PaymentSplitter.sol`, serta **Isolated Settler Worker** (`services/settler`) yang mengonsumsi antrean Redis Stream dan mengeksekusi *settlement* atomik *on-chain* hanya setelah *upstream* mengembalikan respons sukses (`2xx`).

---

## 2. Scope Boundaries

### In-Scope (WAJIB Dikerjakan)

1. **Perluasan `crates/pay402-core` (`eip3009.rs` & protokol):**
   - Implementasi `compute_request_hash(method, path, mcp_tool, body)` berbasis SHA-256 (`sha2` + `hex`).
   - Implementasi `compute_nonce(chain_id, splitter, provider, fee_bps, request_hash, salt)` menggunakan ABI encoding 192-byte identik dengan `PaymentSplitter.computeNonce` dan wajib lulus asersi vektor referensi Fase 1: `0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`.
   - Implementasi verifikasi EIP-712 `ReceiveWithAuthorization` (`ecrecover`, cek `to == splitter`, `value == required_amount`, validitas jendela waktu `validAfter`/`validBefore`, dan `nonce == compute_nonce(...)`).
2. **Migrasi Database `infra/migrations/0002_settlement_events.sql`:**
   - Menambahkan tabel *append-only* `settlement_events` (`id`, `ledger_id`, `attempt_number`, `status`, `tx_hash`, `error_code`, `error_message`, `gas_used`, `created_at`) serta view `v_payment_ledger_latest` agar `payment_ledger` tetap 100% *immutable* (nol `UPDATE`, nol `DELETE`).
   - Memberikan hak `INSERT`/`SELECT` yang sesuai kepada `pay402_settler` dan `SELECT` kepada `pay402_dashboard` pada tabel dan view baru tersebut.
3. **Core Reverse Proxy (`services/proxy`):**
   - Koneksi pool PostgreSQL (`sqlx`, role `pay402_proxy`) dan Redis (`redis` async connection manager).
   - Routing REST (`ANY /p/{slug}` dan `ANY /p/{slug}/{*rest}`) serta MCP (`POST /mcp/{slug}` dengan `classify_mcp_payload`: metode gratis di-passthrough, `tools/call` ditagih, batch JSON-RPC ditolak `400`).
   - Penerbit tantangan `402 Payment Required` (`X-PAYMENT-REQUIRED` Base64 JSON) dengan penyimpanan state tantangan di Redis (`challenge:{nonce}`, TTL 60 detik).
   - Verifikasi `X-PAYMENT`, kunci anti-*replay* atomik (`SET nonce:{nonce} ... NX EX 300`), pengecekan saldo `USDC.balanceOf(payer)` via read-only RPC (`eth_call`), serta verifikasi `USDC.authorizationState(payer, nonce) == false`.
   - **SSRF Socket & DNS Guard (`ssrf.rs`):** Validasi URL (`http`/`https` saja), resolusi DNS eksplisit + *IP pinning* (mencegah DNS rebinding), blokir seluruh IP privat/loopback/link-local/metadata/CGNAT/multicast/unspecified baik IPv4 maupun IPv6-mapped IPv4 (`::ffff:0:0/96`), dan matikan HTTP auto-redirect (`redirect::Policy::none()`).
   - **Forwarder (`forwarder.rs`):** Batas ukuran request body maksimal **2 MiB**, timeout koneksi dan baca ketat, pembersihan (*strip*) seluruh header sensitif (`X-PAYMENT`, `X-AGENT-POLICY-KEY`, `X-PAYMENT-REQUIRED`, `Authorization`, header *hop-by-hop*), serta penyuntikan `X-Pay402-Request-Id`, `X-Pay402-Verified: true`, dan `X-Pay402-Payer`.
   - **Post-2xx Settlement Enqueue:** Catat entri ke `payment_ledger` dan kirim event ke Redis Stream `stream:settlements` **hanya jika** upstream membalas `2xx`. Jika upstream `5xx` atau timeout, catat `aborted_upstream_fail` tanpa enqueue ke `stream:settlements` dan kembalikan `502`/`504`.
4. **Isolated Settler Worker (`services/settler`):**
   - Satu-satunya binary yang membaca `RELAYER_PRIVATE_KEY` melalui abstraksi trait `SettlementSigner` (siap diganti AWS/GCP KMS di Fase 6).
   - Consumer Group Redis Stream (`XGROUP CREATE ... MKSTREAM` + `XREADGROUP`) pada `stream:settlements` dengan *graceful shutdown* (`SIGINT`/`SIGTERM`).
   - Validasi ulang `fee_bps <= 500`, validasi batas gas (`MAX_GAS_PRICE_GWEI`), pemanggilan `PaymentSplitter.settle(...)` via `alloy`, menunggu konfirmasi receipt, dan `XACK` setelah tercatat di `settlement_events`.
   - Mekanisme *exponential backoff retry* untuk kegagalan transien RPC dan perpindahan ke Dead-Letter Stream (`stream:settlements:dlq`) + status `manual_review` setelah melewati batas percobaan (`MAX_SETTLE_RETRIES`).
5. **Mock Upstream & Suite Uji Integrasi End-to-End:**
   - Server `tests/mock-upstream/` (REST + MCP JSON-RPC + endpoint gagal `500` + endpoint lambat timeout + endpoint inspeksi header untuk membuktikan header sensitif di-strip).
   - Tes integrasi *end-to-end* terotomasi (`make e2e-phase2`) terhadap PostgreSQL + Redis + Anvil lokal (`MockUSDC` + `PaymentSplitter`).
6. **Pembaruan Operasional:** Target baru di `Makefile` (`e2e-phase2`, pembaruan `migrate` untuk menjalankan semua file migrasi terurut), pembaruan `.env.example`, dan pembaruan `docs/prd/STATUS.md`.

### Out-of-Scope (JANGAN Dikerjakan di Fase Ini)

- Implementasi Server-Side Agent Budget Firewall berbasis Redis Lua Script (kuota harian, *loop circuit breaker*, *kill-switch*, whitelist per agen) — **Fase 3**.
- Pembuatan paket Client SDK Python (`pay402-agent`) dan TypeScript (`@pay402-agent/sdk`) — **Fase 3**.
- Pembuatan Dashboard Next.js dan Control Plane API — **Fase 4**.
- Load testing k6 skala besar dan deploy Base Mainnet — **Fase 5 & Fase 6**.

---

## 3. Directory & Module Additions

```text
pay402-platform/
├── crates/
│   └── pay402-core/
│       └── src/
│           ├── lib.rs
│           ├── money.rs
│           ├── protocol.rs       # Perluas struct challenge/proof/settlement event bila perlu
│           ├── mcp.rs
│           └── eip3009.rs        # BARU: compute_request_hash, compute_nonce, EIP-712 verifier
├── services/
│   ├── proxy/
│   │   └── src/
│   │       ├── main.rs           # Axum bootstrap, state init, graceful shutdown
│   │       ├── config.rs         # Env config (DILARANG memuat RELAYER_PRIVATE_KEY)
│   │       ├── db.rs             # Query paid_routes & insert payment_ledger
│   │       ├── rpc.rs            # Read-only eth_call: balanceOf & authorizationState
│   │       ├── ssrf.rs           # DNS resolver + IP CIDR blocker + IP-pinned HTTP client
│   │       ├── forwarder.rs      # Header sanitization, body cap 2 MiB, timeout, forwarding
│   │       └── handlers.rs       # /healthz, /p/{slug}, /mcp/{slug} + alur HTTP 402
│   └── settler/
│       └── src/
│           ├── main.rs           # Consumer loop Redis Stream + graceful shutdown
│           ├── config.rs         # Env config + redaksi RELAYER_PRIVATE_KEY
│           ├── signer.rs         # Trait SettlementSigner + LocalPrivateKeySigner
│           ├── tx_manager.rs     # Alloy contract call PaymentSplitter.settle + gas cap
│           └── db.rs             # Append-only insert ke settlement_events
├── infra/
│   └── migrations/
│       ├── 0001_init.sql
│       └── 0002_settlement_events.sql   # BARU: append-only settlement_events + view latest
└── tests/
    └── mock-upstream/            # BARU: Mock REST + MCP server untuk uji lokal & e2e
```

---

## 4. Technical & Security Requirements

### 4.1 Cryptographic Parity (`crates/pay402-core/src/eip3009.rs`)

- Gunakan `alloy` (`alloy-primitives`, `alloy-sol-types`, `alloy-signer`, `alloy-signer-local`) atau kombinasi `alloy` untuk hashing Keccak-256, ABI encoding, EIP-712 signing hash, dan `ecrecover`.
- **`compute_request_hash`:**
  - Formula kanonis: `SHA256(UPPER(method) || "\n" || normalized_path || "\n" || mcp_tool_or_empty || "\n" || raw_body_bytes)`.
  - Hasil dalam format `0x` + 64 karakter hex lowercase.
- **`compute_nonce`:**
  - Formula kanonis 192-byte ABI encoding (identik dengan `PaymentSplitter.computeNonce` di Fase 1):
    ```text
    keccak256(abi.encode(uint256(chain_id), address(splitter), address(provider), uint16(fee_bps), bytes32(request_hash), bytes32(salt)))
    ```
  - Unit test wajib memverifikasi hasil tepat sama dengan vektor referensi Fase 1:
    `0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`.
- **Verifikasi EIP-712 `ReceiveWithAuthorization`:**
  - Domain EIP-712: `name = "USDC"`, `version = "2"`, `chainId = chain_id`, `verifyingContract = usdc_address`.
  - PrimaryType: `ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)`.
  - Validasi ketat:
    1. `authorization.to == splitter_address`
    2. `authorization.value == expected_amount_micro_usdc` (eksak, bukan `>=`)
    3. `authorization.nonce == expected_nonce`
    4. `valid_after <= now` dan `valid_before >= now + 10` dan `valid_before - valid_after <= 120`
    5. `ecrecover(eip712_digest, signature) == authorization.from` (wajib tolak signature malleable / s-high).

### 4.2 Database Migration (`infra/migrations/0002_settlement_events.sql`)

- Idempoten (`CREATE TABLE IF NOT EXISTS`, `CREATE OR REPLACE VIEW`, `CREATE INDEX IF NOT EXISTS`).
- Tabel `settlement_events`:
  - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
  - `ledger_id UUID NOT NULL REFERENCES payment_ledger(id) ON DELETE RESTRICT`
  - `attempt_number INTEGER NOT NULL CHECK (attempt_number > 0)`
  - `status VARCHAR(32) NOT NULL CHECK (status IN ('settling', 'settled', 'settle_failed_retrying', 'manual_review'))`
  - `tx_hash VARCHAR(66) CHECK (tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-fA-F]{64}$')`
  - `error_code VARCHAR(64)`
  - `error_message TEXT`
  - `gas_used BIGINT CHECK (gas_used IS NULL OR gas_used >= 0)`
  - `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
  - `UNIQUE (ledger_id, attempt_number)`
- View `v_payment_ledger_latest`: menggabungkan `payment_ledger` dengan baris terbaru dari `settlement_events` (berdasarkan `attempt_number DESC`) untuk pembacaan status mutakhir tanpa pernah mengubah baris `payment_ledger`.
- Hak akses: `GRANT INSERT, SELECT ON settlement_events TO pay402_settler;` dan `GRANT SELECT ON settlement_events, v_payment_ledger_latest TO pay402_dashboard, pay402_proxy;`. Pastikan `UPDATE` dan `DELETE` tidak diberikan ke role aplikasi mana pun.

### 4.3 SSRF Defense (`services/proxy/src/ssrf.rs`)

- Hanya izinkan skema `http` atau `https` (tolak `file`, `gopher`, `ftp`, dll.).
- Lakukan resolusi DNS secara eksplisit, periksa **seluruh** alamat IP yang dikembalikan DNS, lalu pin IP yang sudah tervalidasi langsung ke HTTP client (`reqwest::ClientBuilder::resolve` atau custom connector) agar kebal terhadap serangan **DNS Rebinding**.
- Tolak seluruh rentang IP berikut:
  - IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT), `127.0.0.0/8`, `169.254.0.0/16` (link-local & cloud metadata), `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `224.0.0.0/4` (multicast), `240.0.0.0/4`.
  - IPv6: `::/128`, `::1/128`, `fc00::/7` (ULA), `fe80::/10` (link-local), `ff00::/8` (multicast), serta **IPv4-mapped IPv6 (`::ffff:0:0/96`)** yang harus diekstrak ke IPv4 dan divalidasi ulang terhadap daftar blokir IPv4 di atas.
- Matikan auto-redirect (`redirect::Policy::none()`) agar upstream tidak bisa membelokkan proxy ke `http://169.254.169.254` lewat respons `302 Found`.
- **Test/Dev Escape Hatch yang Aman:** Izinkan loopback **hanya** jika konfigurasi eksplisit `PAY402_ALLOW_LOCAL_UPSTREAM=true` diaktifkan (default WAJIB `false` — fail closed) dan log peringatan eksplisit saat startup bila aktif. Unit test `ssrf.rs` tetap wajib menguji mode default (`false`) memblokir `127.0.0.1`, `169.254.169.254`, `10.0.0.1`, `::1`, dan `[::ffff:127.0.0.1]`.

### 4.4 Core Reverse Proxy Flow (`services/proxy`)

1. **Request Intake & Limit:** Pasang `DefaultBodyLimit::max(2 * 1024 * 1024)` (2 MiB) pada router Axum. Generate `request_id` unik (`req_<uuid>`).
2. **Route Lookup & MCP Classification:**
   - Untuk `POST /mcp/{slug}`: jalankan `classify_mcp_payload`.
     - Jika batch JSON-RPC -> balas `400` (`MCP_BATCH_UNSUPPORTED`).
     - Jika metode gratis (`initialize`, `ping`, `tools/list`, dll.) -> langsung forward ke upstream setelah cek SSRF (tanpa tagihan 402).
     - Jika `tools/call` -> cari rute di `paid_routes` berdasarkan `(slug, protocol='mcp', mcp_tool_name)`.
   - Untuk `ANY /p/{slug}` atau `/p/{slug}/{*rest}`: cari rute aktif di `paid_routes` berdasarkan `(slug, protocol='rest')`.
3. **Alur Tanpa Header `X-PAYMENT` (Challenge `402`):**
   - Hitung `request_hash`, buat `salt` acak 32-byte (`OsRng`), hitung `nonce = compute_nonce(...)`, set `expires_at = now + 60`.
   - Simpan payload tantangan di Redis key `challenge:{nonce}` (TTL 60 detik, berisi `route_id`, `request_hash`, `salt`, `amount_micro_usdc`, `fee_bps`, `provider_wallet`, `expires_at`).
   - Kembalikan `402 Payment Required` dengan `X-PAYMENT-REQUIRED` (Base64 JSON) dan `Cache-Control: no-store`.
4. **Alur Dengan Header `X-PAYMENT` (Verify -> Forward -> Enqueue):**
   - Decode Base64 `X-PAYMENT` (batas 16 KiB).
   - Ambil data tantangan dari Redis `challenge:{nonce}`. Jika tidak ditemukan/kedaluwarsa -> balas `402` (`PAYMENT_INVALID_PROOF`).
   - Verifikasi `request_hash` request saat ini cocok dengan `challenge.request_hash` (mencegah modifikasi body pasca-signing).
   - Verifikasi tanda tangan EIP-712 `ReceiveWithAuthorization` dan `compute_nonce`.
   - Kunci anti-*replay* atomik di Redis: `SET nonce:{nonce} {payer} NX EX 300`. Jika sudah ada -> balas `409 Conflict` (`NONCE_REPLAY_DETECTED`).
   - Panggil read-only RPC (`eth_call`): pastikan `USDC.balanceOf(payer) >= amount` dan `USDC.authorizationState(payer, nonce) == false`. Jika gagal -> balas `402` (`PAYMENT_INVALID_PROOF`).
   - **Forward ke Upstream:** Lewati SSRF guard, strip header sensitif (`X-PAYMENT`, `X-AGENT-POLICY-KEY`, `X-PAYMENT-REQUIRED`, `Authorization`, hop-by-hop), suntik `X-Pay402-Request-Id`, `X-Pay402-Verified: true`, `X-Pay402-Payer`, lalu kirim dengan timeout ketat (default 25 detik).
   - **Evaluasi Status Upstream:**
     - Jika upstream membalas **`2xx`**: hitung `(provider_amount, fee_amount)` lewat `MicroUsdc::split_fee`, insert ke `payment_ledger` (`status = 'settling'`), kirim `SettlementEvent` (termasuk `salt`, `request_hash`, `v`, `r`, `s`, `valid_after`, `valid_before`, `provider_wallet`, `fee_bps`, `amount_micro_usdc`) ke Redis Stream `stream:settlements`, lalu kembalikan respons upstream ke klien beserta header `X-PAYMENT-RESPONSE` (`status: "queued"`, `ledgerId`).
     - Jika upstream **`5xx`**, gagal koneksi, atau timeout: insert ke `payment_ledger` (`status = 'aborted_upstream_fail'`), **JANGAN** kirim ke `stream:settlements`, dan balas `502` (`UPSTREAM_BAD_RESPONSE`) atau `504` (`UPSTREAM_TIMEOUT`).
   - **Fail Closed:** Jika Redis atau PostgreSQL gagal diakses saat memproses rute berbayar, balas `503 Service Unavailable`, jangan pernah meloloskan request gratis.

### 4.5 Isolated Settler Worker (`services/settler`)

- Buat Consumer Group `settlers` pada `stream:settlements` (idempoten, abaikan error `BUSYGROUP`).
- Proses setiap pesan:
  1. Validasi ulang `fee_bps <= 500`, alamat non-zero, dan `amount_micro_usdc > 0`.
  2. Cek harga gas jaringan; jika melebihi `MAX_GAS_PRICE_GWEI`, tunda dengan backoff (jangan kirim transaksi merugi).
  3. Catat atau cek attempt di `settlement_events`, lalu panggil `PaymentSplitter.settle(from, provider, amount, feeBps, validAfter, validBefore, requestHash, salt, v, r, s)` via `alloy`.
  4. Tunggu *transaction receipt*:
     - Jika `status == true`: insert `settlement_events` (`status = 'settled'`, `tx_hash`, `gas_used`) lalu `XACK`.
     - Jika revert permanen (mis. saldo habis/expired/nonce sudah dipakai): insert `settlement_events` (`status = 'manual_review'`, `error_message`), kirim ke `stream:settlements:dlq`, lalu `XACK`.
     - Jika error jaringan/RPC transien: insert `settlement_events` (`status = 'settle_failed_retrying'`), retry dengan *exponential backoff* hingga `MAX_SETTLE_RETRIES` (default 3), lalu pindahkan ke `stream:settlements:dlq` + `manual_review` jika tetap gagal.
- **Process Isolation Audit:** Pastikan `services/proxy` tetap memiliki **0 referensi** ke `RELAYER_PRIVATE_KEY` dan `SettlementSigner`.

---

## 5. Acceptance Criteria (Definition of Done)

Fase 2 dinyatakan **SELESAI** hanya jika seluruh verifikasi berikut lulus di terminal lokal:

1. `make check` lulus bersih (`cargo fmt --all -- --check` dan `cargo clippy --workspace --all-targets -- -D warnings` dengan 0 warning Clippy; notice `unused_workspace_dependencies` untuk `sha2`/`hex` seharusnya ikut hilang).
2. `make test` lulus 100% seluruh unit test Rust, termasuk:
   - Test `compute_nonce` di `pay402-core` cocok 100% dengan vektor kanonis Fase 1 (`0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e`).
   - Test verifikasi EIP-712 `ReceiveWithAuthorization` (valid signature, wrong value, wrong recipient, expired window, modified body/requestHash, malleable signature).
   - Test unit SSRF guard memblokir `127.0.0.1`, `169.254.169.254`, `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, `::1`, dan `[::ffff:127.0.0.1]`.
3. `make infra-up && make migrate` berhasil menerapkan `0001_init.sql` dan `0002_settlement_events.sql` secara idempoten (diuji 2x berturut-turut) dan memverifikasi tabel `settlement_events` + view `v_payment_ledger_latest`.
4. `make e2e-phase2` lulus 100% end-to-end terhadap Postgres + Redis + Anvil lokal (`MockUSDC` + `PaymentSplitter` + `mock-upstream` + `proxy` + `settler`), memverifikasi minimal 6 skenario wajib:
   - **Skenario 1 (REST Happy Path):** Request tanpa bayar -> `402` -> sign EIP-3009 -> retry -> `200 OK` + `X-PAYMENT-RESPONSE`, lalu saldo *on-chain* Anvil terbukti berubah eksak (`provider += 98.5%`, `treasury += 1.5%`, `splitter == 0`), dan `settlement_events` tercatat `settled` dengan `tx_hash` valid.
   - **Skenario 2 (MCP Free vs Paid Tool):** `tools/list` lolos gratis (`200 OK`); `tools/call` menagih `402` lalu sukses `200 OK` dan settle *on-chain*; JSON-RPC batch array ditolak `400 MCP_BATCH_UNSUPPORTED`.
   - **Skenario 3 (Header Sanitization):** `mock-upstream` mengonfirmasi tidak pernah menerima header `X-PAYMENT` maupun `X-AGENT-POLICY-KEY`, dan menerima `X-Pay402-Verified: true`.
   - **Skenario 4 (Body Tampering Detection):** Mengubah 1 byte body setelah signing ditolak `402 PAYMENT_INVALID_PROOF`.
   - **Skenario 5 (Replay Protection):** Mengirim ulang `X-PAYMENT` dengan nonce sama ditolak `409 NONCE_REPLAY_DETECTED`.
   - **Skenario 6 (Upstream 500 No-Charge Guarantee):** Request ke endpoint gagal (`500`) dibalas `502 UPSTREAM_BAD_RESPONSE`, tercatat `aborted_upstream_fail`, tidak masuk `stream:settlements`, dan saldo USDC payer di Anvil **tidak berkurang**.
5. Audit isolasi & regresi: nol referensi `RELAYER_PRIVATE_KEY` di `services/proxy/`, nol floating-point uang di seluruh workspace, serta `make contracts-test` tetap lulus 100%.
6. `docs/prd/STATUS.md` diperbarui dengan status Fase 2 `DONE` dan ringkasan hasil seluruh verifikasi.