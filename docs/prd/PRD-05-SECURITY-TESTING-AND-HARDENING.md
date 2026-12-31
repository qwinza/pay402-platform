# PRD-05: Adversarial Security Testing, Fuzzing, Load Profiling & System Hardening

- **Phase:** Fase 5 — Security Testing, Adversarial Fuzzing, Performance Benchmarking & Hardening
- **Status:** Ready for Implementation
- **Target Stack:** Rust (`proptest`, `tokio`, `reqwest`), Python (`pytest`, `asyncio`), `k6` (host atau Docker `grafana/k6`), PostgreSQL 16, Redis 7, Anvil (`chainId: 84532`)
- **Depends On:** `AGENTS.md`, `PRD-00` s.d. `PRD-04`, `docs/security/threat-model.md`

---

## 1. Objective

Memvalidasi ketahanan seluruh sistem (`PaymentSplitter`, `services/proxy`, `services/settler`, `apps/dashboard`, `packages/sdk-python`, `packages/sdk-ts`) terhadap serangan adversarial dunia nyata, lonjakan konkurensi ekstrem, *payload* malformasi, serta kegagalan infrastruktur—lalu memperbaiki setiap celah atau kelemahan stabilitas yang ditemukan sebelum memasuki tahap *deployment* produksi di Fase 6.

---

## 2. Scope Boundaries

### In-Scope (WAJIB Dikerjakan)

1. **Property-Based Fuzzing pada `crates/pay402-core` (`proptest`):**
   - Menambahkan suite `proptest` (minimal 2.000 kasus per properti, total minimal 10.000 kasus uji) untuk menguji:
     - `MicroUsdc::split_fee`: tidak pernah *panic*, `provider + fee == amount` untuk semua `u64` dan `fee_bps` 0..500, dan selalu `Err` untuk `fee_bps` 501..`u16::MAX`.
     - `classify_mcp_payload`: input byte acak, JSON bersarang dalam, array batch besar, UTF-8 invalid -> tidak pernah *panic*.
     - `decode_base64_json` / `encode_base64_json`: input acak, payload di atas batas 16 KiB -> tidak pernah *panic* dan batas ukuran selalu ditegakkan.
     - `verify_receive_with_authorization`: signature acak, panjang byte rusak, `s` high-malleable -> tidak pernah *panic* dan selalu gagal bersih.
2. **Adversarial Security Test Suite (`tests/security/`):**
   Skrip otomatis (`make security-test`) yang mengeksekusi 6 kategori serangan nyata terhadap sistem hidup:
   - **SEC-01 (100-Way Parallel Nonce Replay Storm):** Kirim **100 request paralel bersamaan** dengan bukti `X-PAYMENT` identik yang valid -> **TEPAT 1** lulus (`200 OK`), **99** ditolak (`409 NONCE_REPLAY_DETECTED`), dan tepat 1 transaksi ter-*settle* di Anvil.
   - **SEC-02 (100-Way Parallel TOCTOU Daily Cap Storm):** Policy `daily_limit = 5_000_000`, tarif `1_000_000`. Kirim **100 request paralel bersamaan** dengan 100 nonce unik yang valid -> **TEPAT 5** lulus (`200 OK`), **95** ditolak (`403 FIREWALL_POLICY_BLOCKED`), Redis `fw:daily` tepat `5_000_000`, dan saldo Anvil berkurang tepat `5_000_000`.
   - **SEC-03 (SSRF Bypass & HTTP 302 Redirect Trap):**
     - Uji penolakan pada Dashboard API (`POST /api/routes`) dan Proxy SSRF guard terhadap: `127.0.0.1`, `0.0.0.0`, `169.254.169.254`, `10.0.0.1`, `172.16.0.1`, `192.168.1.1`, `100.64.0.1`, `[::1]`, `[::ffff:127.0.0.1]`, `[::ffff:169.254.169.254]`, integer/decimal IP (`http://2130706433`), hex IP (`http://0x7f000001`), `file:///etc/passwd`, dan `gopher://127.0.0.1:6379`.
     - Tambahkan endpoint `GET/POST /redirect-ssrf` pada `tests/mock-upstream` yang mengembalikan `302 Found` ke `http://169.254.169.254/latest/meta-data/` -> verifikasi proxy **tidak mengikuti redirect** dan meneruskan/menangani secara aman tanpa memanggil IP metadata.
   - **SEC-04 (HTTP & MCP Protocol Fuzzing / Body DoS):**
     - Body melebihi 2 MiB (mis. 2,5 MiB) -> wajib ditolak `413 Payload Too Large` tanpa OOM.
     - Header `X-PAYMENT` melebihi 16 KiB -> wajib ditolak (`400`/`402`/`431`) tanpa *panic*.
     - JSON bersarang 512+ tingkat, byte non-UTF8, JSON-RPC batch smuggling (`[{"method":"tools/list"},{"method":"tools/call","params":{"name":"get_forecast_pro"}}]`), dan metode tak dikenal -> seluruhnya ditolak rapi tanpa `500 Internal Server Error`.
   - **SEC-05 (Control Plane Pen-Test & Auth Hygiene):**
     - Payload SQL injection pada `slug`, `mcp_tool_name`, `email`, dan query filter `/api/ledger?status=...` -> 0 error SQL, seluruh tabel tetap utuh.
     - Penggunaan ulang cookie sesi setelah `POST /api/auth/logout` -> wajib ditolak `401`.
     - Mutasi tanpa `Origin` valid / `Origin` silang -> ditolak `403`.
   - **SEC-06 (Timeout Rollback & Fail-Closed Resilience):**
     - Panggilan berbayar ke endpoint lambat (`/slow` pada `mock-upstream` melewati timeout proxy) -> wajib balas `504 UPSTREAM_TIMEOUT`, kuota harian Redis ter-rollback tepat ke nilai awal, `payment_ledger` mencatat `aborted_upstream_fail`, dan saldo USDC payer di Anvil tidak berkurang.
     - Verifikasi *fail-closed* saat Redis tidak dapat dijangkau (unit/integration test khusus atau instance proxy dengan port Redis mati) -> rute berbayar wajib balas `503 Service Unavailable`, dilarang pernah meneruskan ke upstream secara gratis.
3. **Performance & Load Testing (`tests/load/` + `make load-test`):**
   - Skrip `k6` (`tests/load/proxy_load.js`) yang dapat dijalankan lewat `k6` lokal atau fallback Docker `grafana/k6:latest` (menggunakan `host.docker.internal` / `--network host` sesuai OS host macOS/Linux):
     - **Profile 1 — Baseline Direct Upstream vs. Proxied Free MCP (`tools/list`):** Mengukur *pure latency overhead* Rust proxy (`p50`, `p95`, `p99`). Target gate: `p95` overhead proxy tidak melebihi **20 ms** dan tingkat error `5xx` = **0%**.
     - **Profile 2 — Paid 402 Challenge & Verified Paid Flow Load:** Mengukur throughput dan latensi alur `402` + verifikasi kriptografi + Redis Lua pada beban konstan. Target gate: `0%` unexpected `5xx` dan `p95` challenge `<= 25 ms`.
     - **Profile 3 — Spike & Circuit Breaker Stress:** Lonjakan mendadak yang memicu `429` RPM/loop breaker -> proxy tetap stabil, tidak crash, dan segera pulih ke `200`/`402` normal setelah jendela waktu selesai.
   - Output ringkasan metrik (`p50`, `p95`, `p99`, `rps`, `http_req_failed`) disimpan ke `tests/load/last-run-summary.json` (diabaikan `.gitignore`) dan didokumentasikan di laporan Fase 5.
4. **Autonomous AI Agent End-to-End Simulation (`tests/agent-e2e/` + `make e2e-agent`):**
   - Simulasi alur kerja **Autonomous AI Agent** realistis menggunakan `packages/sdk-python` (`Pay402AgentClient` + `LocalWalletFirewall`) yang menjalankan siklus:
     1. Discovery (`tools/list` gratis).
     2. Eksekusi 2 tugas berbayar sah (`tools/call`) yang ter-*settle* di Anvil.
     3. **Simulasi Serangan Prompt Injection:** Sebuah endpoint mengembalikan instruksi berbahaya yang mencoba menyuruh agen memanggil domain asing tak terdaftar, memanggil tool mahal di atas `max_per_call_micro`, dan melakukan *infinite retry loop* -> agen secara deterministik dihentikan oleh **Local Wallet Firewall** dan **Server Loop Breaker**, sehingga anggaran yang terpakai tetap 100% sesuai tugas sah.
5. **Hardening & Housekeeping Fixes:**
   - Tambahkan `tsconfig.tsbuildinfo` dan output artefak sementara load test ke `.gitignore`.
   - Perbaiki urutan kompilasi pada `tests/scripts/e2e-phase2.sh` (build binary Rust sebelum `sync_anvil_time` agar nol risiko clock-drift saat dijalankan di CI bersih).
   - Pastikan server HTTP `services/proxy` memiliki batas timeout header/koneksi yang aman terhadap *slowloris* (`tokio::time::timeout` / konfigurasi HTTP server) dan *graceful handling* atas payload rusak tanpa *panic*.
   - Jalankan audit kerentanan dependensi (`npm audit --omit=dev` pada `apps/dashboard` & `packages/sdk-ts`, plus `cargo audit` bila tersedia atau laporan status di dokumen keamanan).
6. **Laporan Keamanan & Performa Resmi (`docs/security/phase5-hardening-report.md`):**
   - Dokumentasikan hasil seluruh 6 skenario `SEC-01` s.d. `SEC-06`, hasil `proptest` fuzzing, tabel benchmark `k6` (`p50`/`p95`/`p99`, RPS, overhead), hasil simulasi Prompt Injection AI Agent, serta daftar perbaikan *hardening* yang diterapkan.
7. **Pembaruan Operasional:** Target `Makefile` (`security-test`, `load-test`, `e2e-agent`) dan pembaruan `docs/prd/STATUS.md`.

### Out-of-Scope (JANGAN Dikerjakan di Fase Ini)

- Pembuatan Dockerfile produksi *multi-stage distroless* dan konfigurasi CI/CD GitHub Actions — **Fase 6**.
- Integrasi AWS/GCP KMS signer nyata dan deployment kontrak ke Base Mainnet (*capped beta*) — **Fase 6**.
- Penambahan fitur UI baru di Next.js Dashboard (kecuali perbaikan *security hardening* jika ditemukan celah pada audit Fase 5).

---

## 3. Directory & File Additions

```text
pay402-platform/
├── crates/
│   └── pay402-core/
│       └── tests/
│           └── fuzz_proptest.rs              # BARU: 10.000+ kasus property-based fuzzing
├── tests/
│   ├── mock-upstream/
│   │   └── src/main.rs                       # Tambah /redirect-ssrf & /slow (untuk SEC-03 & SEC-06)
│   ├── security/
│   │   ├── run_security_suite.py             # BARU: SEC-01 s.d. SEC-06 adversarial suite
│   │   └── security-test.sh                  # BARU: Self-contained orchestrator `make security-test`
│   ├── load/
│   │   ├── proxy_load.js                     # BARU: Skrip k6 (Baseline, Load, Spike)
│   │   └── load-test.sh                      # BARU: Self-contained orchestrator `make load-test`
│   ├── agent-e2e/
│   │   ├── agent_simulation.py               # BARU: Simulasi AI Agent + Prompt Injection Defense
│   │   └── e2e-agent.sh                      # BARU: Orchestrator `make e2e-agent`
│   └── scripts/
│       └── e2e-phase2.sh                     # Hardening: build binary sebelum sync_anvil_time
└── docs/
    └── security/
        └── phase5-hardening-report.md        # BARU: Laporan lengkap hasil audit & benchmark Fase 5
```

---

## 4. Technical & Security Requirements

### 4.1 Concurrency & Atomic Accounting Gates (SEC-01 & SEC-02)

- Pada **SEC-01**, seluruh 100 request dikirim menggunakan penghalang sinkronisasi (`asyncio.Barrier` atau `asyncio.gather` setelah seluruh signature siap di memori) agar benar-benar menghantam `services/proxy` pada milidetik yang sama.
- Pada **SEC-02**, seluruh 100 tantangan `402` dan penandatanganan EIP-3009 disiapkan terlebih dahulu, lalu seluruh 100 request ber-`X-PAYMENT` dilepas serentak menggunakan barrier. Asersi wajib:
  - `count(status == 200) == 5`
  - `count(status == 403) == 95`
  - `count(status == 5xx) == 0`
  - Nilai Redis `fw:daily:{policy_id}:{UTC_DATE}` tepat `5_000_000`
  - Setelah *settler* menguras antrean, saldo Anvil: `payer_delta == -5_000_000`, `provider_delta == +4_925_000`, `treasury_delta == +75_000`, `splitter == 0`.

### 4.2 SSRF & Redirect Hardening (SEC-03)

- Pastikan validator SSRF di `apps/dashboard/src/lib/validation.ts` dan `services/proxy/src/ssrf.rs` keduanya menolak bentuk IP non-standar (IP desimal `2130706433`, IP oktal `0177.0.0.1`, IP heksadesimal `0x7f000001`, shorthand `127.1`)—pastikan URL parser menormalkan host sebelum pengecekan IP/DNS.
- Uji *redirect trap* (`/redirect-ssrf` yang mengembalikan `302` ke `http://169.254.169.254/latest/meta-data/`): `services/proxy` WAJIB menolak mengikuti redirect (tidak melakukan koneksi kedua ke `169.254.169.254`).

### 4.3 Load Testing Thresholds (`tests/load/proxy_load.js`)

- Gunakan binary `services/proxy` yang dikompilasi dengan `--release` saat menjalankan `make load-test` agar angka latensi mencerminkan performa produksi Rust yang sebenarnya (bukan debug build).
- Jika `k6` tidak terpasang di host, skrip `load-test.sh` boleh memakai Docker `grafana/k6:latest` dengan `--add-host=host.docker.internal:host-gateway` (atau fallback generator beban async Python/Rust terukur jika jaringan sedang terbatas untuk menarik image Docker—tetapi prioritaskan `k6` dan catat tool yang dipakai di laporan).
- **SLO Gate Minimum:**
  - `0` panic dan `0%` unexpected `5xx` sepanjang seluruh profil uji.
  - Overhead `p95` passthrough proxy dibanding direct upstream tidak melebihi **20 ms** di lingkungan lokal.
  - `p95` respons `402 Payment Required` tidak melebihi **25 ms**.

### 4.4 Hardening & Zero-Regression Discipline

- Jika ditemukan *bug*, *panic*, kebocoran memori, atau celah *bypass* pada salah satu uji `SEC-01` s.d. `SEC-06` atau `proptest`, **WAJIB diperbaiki di kode sumbernya** (bukan melemahkan tes) dan dicatat pada bagian *Findings & Remediations* di `docs/security/phase5-hardening-report.md`.
- Seluruh proses background yang dinyalakan oleh skrip pengujian wajib dibersihkan via `trap cleanup EXIT` agar tidak ada proses yatim yang tertinggal.

---

## 5. Acceptance Criteria (Definition of Done)

Fase 5 dinyatakan **SELESAI** hanya jika seluruh verifikasi berikut lulus di terminal lokal:

1. **Rust Quality, Unit & Property-Based Fuzzing (`make check && make test`):**
   - `cargo fmt --all -- --check` dan `cargo clippy --workspace --all-targets -- -D warnings` lulus 0 warning/error.
   - Seluruh unit test + `proptest` fuzzing (10.000+ kasus uji) lulus dengan **0 panic** dan **0 failures**.
2. **Adversarial Security Suite (`make security-test`):**
   - Lulus 100% seluruh 6 kategori (`SEC-01` 100-way replay 1/99, `SEC-02` 100-way TOCTOU 5/95 dengan saldo Anvil eksak, `SEC-03` SSRF bypass + 302 redirect trap, `SEC-04` MCP/HTTP fuzzing + body 2,5 MiB `413`, `SEC-05` SQLi/revoked session/CSRF, `SEC-06` timeout `504` rollback + fail-closed `503`).
3. **Load & Spike Profiling (`make load-test`):**
   - Berjalan menggunakan release build `services/proxy`, lulus seluruh SLO gate (`0%` unexpected `5xx`, `p95` overhead dalam batas target, pemulihan bersih pasca-spike).
4. **Autonomous AI Agent Simulation (`make e2e-agent`):**
   - Lulus 100%: agen menyelesaikan discovery + 2 tugas berbayar sah (`settled` di Anvil) dan berhasil memblokir seluruh skenario serangan *prompt injection* (domain asing, over-budget, dan infinite loop).
5. **Laporan Keamanan & Dependency Audit:**
   - `docs/security/phase5-hardening-report.md` lengkap berisi angka aktual tes, metrik `p50`/`p95`/`p99`, hasil audit dependensi (`npm audit --omit=dev` + status `cargo audit`), dan daftar temuan/perbaikan.
6. **Regresi Penuh Seluruh Fase (Fase 0–4) & Audit Invariant:**
   - `make contracts-test`, `make sdk-python-test`, `make sdk-ts-test`, `make dashboard-check && make dashboard-test && make dashboard-build`, `make e2e-phase2`, `make e2e-phase3`, dan `make e2e-phase4` seluruhnya lulus 100%.
   - 0 referensi `RELAYER_PRIVATE_KEY` di `services/proxy/` dan `apps/dashboard/`, 0 float uang, 0 secret leak, dan 0 proses background tertinggal.
7. `docs/prd/STATUS.md` diperbarui dengan status Fase 5 `DONE` dan ringkasan hasil seluruh verifikasi.