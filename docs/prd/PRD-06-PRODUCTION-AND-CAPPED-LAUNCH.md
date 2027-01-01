# PRD-06: Production Container Hardening, CI/CD Security Gates, KMS/Multisig & Capped Mainnet Launch

- **Phase:** Fase 6 — Production Hardening, Observability, CI/CD & Capped Beta Launch Readiness
- **Status:** Ready for Implementation
- **Target Stack:** Multi-Stage Distroless/Minimal Non-Root Docker (`UID 65532`), GitHub Actions + Trivy + `cargo-audit`, Rust AWS KMS Signer (`secp256k1` DER), Foundry Base Mainnet Script (`chainId: 8453`), Prometheus `/metrics`, Python/Rust Watchdog Alerting
- **Depends On:** `AGENTS.md`, `PRD-00` s.d. `PRD-05`, `docs/security/phase5-hardening-report.md`

---

## 1. Objective

Menyiapkan seluruh infrastruktur produksi, pemisahan jaringan kontainer, penandatangan transaksi berbasis KMS + verifikasi Multisig Safe, pembatasan transaksi **Capped Beta**, pemantauan metrik + *alerting* anomali, *CI/CD security pipeline*, serta *Incident Runbook* sehingga sistem siap di-deploy ke **Base Mainnet (Capped Beta)** dengan *blast radius* minimal dan pemulihan insiden yang teruji.

---

## 2. Scope Boundaries

### In-Scope (WAJIB Dikerjakan)

1. **Capped Beta Guardrails & Global Emergency Pause (`services/proxy` & `services/settler`):**
   - Konfigurasi batas beta pada `services/proxy`:
     - `PAY402_BETA_MAX_PER_TX_MICRO_USDC` (default aman: `10_000_000` = $10.00; `0` = uncapped). Menolak rute/pembayaran melebihi batas dengan `403` (`BETA_CAP_EXCEEDED`).
     - `PAY402_BETA_GLOBAL_DAILY_CAP_MICRO_USDC` (default aman: `500_000_000` = $500.00/hari lintas seluruh gateway). Ditegakkan secara atomik via Redis Lua (`fw:beta:global_daily:{YYYY-MM-DD}`) lengkap dengan *idempotent rollback* saat upstream gagal (`5xx`/timeout).
     - **Global Emergency Pause:** Key Redis `fw:global:paused` (`"1"`). Saat aktif, seluruh rute berbayar langsung menolak `503 SERVICE_UNAVAILABLE` (`GATEWAY_PAUSED`) kurang dari 1 ms tanpa restart kontainer.
   - Verifikasi ganda di `services/settler`:
     - Tolak mengeksekusi transaksi bila `amount_micro_usdc > SETTLER_BETA_MAX_PER_TX_MICRO_USDC` (pindahkan ke `manual_review` + `stream:settlements:dlq`).
     - Cek saldo ETH relayer (`eth_getBalance`) sebelum transaksi; bila di bawah `SETTLER_MIN_ETH_BALANCE_WEI`, tunda dan log error terstruktur untuk memicu alert.
2. **Production KMS Signer & Production Mode Guard (`services/settler/src/signer.rs`):**
   - Tambahkan `PAY402_ENV` (`development` | `staging` | `production`) dan `SETTLER_SIGNER_MODE` (`local_dev` | `aws_kms`).
   - **Fail-Closed Production Guard:** Jika `PAY402_ENV=production` dan `SETTLER_SIGNER_MODE=local_dev`, `services/settler` WAJIB menolak startup dengan pesan error eksplisit (mencegah kebocoran *raw private key* di produksi).
   - Implementasikan `AwsKmsSigner` (mengimplementasikan trait `SettlementSigner`):
     - Mendukung pemanggilan AWS KMS `GetPublicKey` (ekstraksi alamat EVM dari kunci publik SPKI `secp256k1`) dan `Sign` (`ECDSA_SHA_256` / `MessageType::DIGEST`), decoding ASN.1 DER `(r, s)`, normalisasi **low-s** (anti-malleability EIP-2), serta derivasi recovery ID (`v` / `y_parity`) terhadap alamat EVM publik.
     - Mendukung `AWS_KMS_ENDPOINT_URL` kustom agar 100% dapat diuji terhadap *mock KMS server* lokal tanpa akun AWS nyata.
     - Unit test lengkap untuk parsing SPKI -> alamat EVM, decoding ASN.1 DER, normalisasi low-s, serta uji penolakan `local_dev` saat `PAY402_ENV=production`.
3. **Base Mainnet Multisig-Enforced Deployment Script (`contracts/script/DeployBaseMainnet.s.sol`):**
   - Target kontrak USDC resmi Base Mainnet: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` dengan asersi `block.chainid == 8453`.
   - **Multisig Safety Assertions:** Memastikan `treasury != address(0)`, `initialOwner != address(0)`, `initialRelayer != address(0)`, `treasury != initialRelayer`, `initialOwner != initialRelayer`, dan secara default memverifikasi `treasury.code.length > 0` serta `initialOwner.code.length > 0` (wajib kontrak Multisig Safe, bukan EOA tunggal).
   - Uji Foundry (`contracts/test/DeployBaseMainnet.t.sol`) yang memverifikasi skrip menolak EOA untuk `treasury`/`owner`, menolak `relayer == treasury`, menolak chain ID selain `8453`, dan berhasil men-deploy dengan kontrak *mock Safe* pada simulasi chain ID `8453`.
4. **Hardened Production Dockerfiles & Network-Isolated Compose (`infra/docker/` & `infra/docker-compose.prod.yml`):**
   - Tambahkan mode CLI ringan `--healthcheck` pada binary `pay402-proxy` dan `pay402-settler` (melakukan probe internal HTTP `/healthz` atau cek Redis/DB) agar kontainer **distroless tanpa shell (`sh`/`curl`)** tetap memiliki Docker `HEALTHCHECK` fungsional.
   - `apps/dashboard/next.config.ts`: aktifkan `output: "standalone"` untuk image produksi ramping.
   - Buat 3 Dockerfile *multi-stage non-root* (`UID 65532`):
     - `infra/docker/proxy.Dockerfile` (Rust `--release` -> `gcr.io/distroless/cc-debian12:nonroot`).
     - `infra/docker/settler.Dockerfile` (Rust `--release` -> `gcr.io/distroless/cc-debian12:nonroot`).
     - `infra/docker/dashboard.Dockerfile` (Next.js standalone -> `node:24-slim` non-root `UID 65532`, nol `RELAYER_PRIVATE_KEY`).
   - `infra/docker-compose.prod.yml` dengan isolasi 3 jaringan (`dmz_net`, `internal_data_net` bersifat `internal: true`, `relayer_egress_net`), `read_only: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `tmpfs`, dan batas CPU/RAM.
   - Template Reverse Proxy TLS (`infra/caddy/Caddyfile.example`) yang hanya mengekspos `/p/*`, `/mcp/*`, `/healthz` ke `proxy` serta UI ke `dashboard`, dan memblokir `/metrics` dari internet publik.
5. **Observability (`/metrics`) & Anomaly Alerting Watchdog (`infra/monitor/`):**
   - Endpoint Prometheus `GET /metrics` (terikat ke listener/port internal terpisah, mis. `METRICS_BIND_ADDR=127.0.0.1:9101` untuk `proxy` dan `127.0.0.1:9102` untuk `settler`) yang mengekspor:
     - `pay402_proxy_requests_total{protocol,status}`
     - `pay402_proxy_firewall_blocks_total{reason}`
     - `pay402_proxy_beta_cap_blocks_total{reason}`
     - `pay402_settler_tx_total{outcome}` (`settled`, `retrying`, `dlq`)
   - **Watchdog Monitor (`infra/monitor/watchdog.py` + `infra/monitor/test_watchdog.py`):**
     - Memeriksa 5 indikator kritis secara berkala (mendukung mode `--once` untuk cron/testing):
       1. Saldo ETH relayer di bawah ambang minimum (`ALERT_MIN_RELAYER_ETH_WEI`).
       2. Invariant kontrak: `USDC.balanceOf(PaymentSplitter) > 0` (CRITICAL — harus selalu 0).
       3. Panjang Dead-Letter Stream `XLEN stream:settlements:dlq > 0` (CRITICAL).
       4. Utilisasi Global Beta Daily Cap (`>= 80%` WARN, `>= 100%` CRITICAL).
       5. Kesehatan `/healthz` pada `proxy` dan `dashboard`.
     - Mengirim notifikasi terstruktur ke **Telegram Bot API**, **Discord Webhook**, atau **Generic Webhook URL** dengan deduplikasi *cooldown* di Redis (`alert:cooldown:{key}`, default 300 detik) tanpa membocorkan token/secret di log.
6. **CI/CD Security Pipeline (`.github/workflows/ci.yml`):**
   - Workflow GitHub Actions lengkap dengan 4 job terpisah:
     - `rust-security-ci`: `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --workspace`, `cargo audit`, serta audit grep isolasi `RELAYER_PRIVATE_KEY` dan zero-float uang.
     - `contracts-ci`: `forge build`, `forge test`, `slither --fail-medium`.
     - `sdk-and-dashboard-ci`: Python SDK `pytest`, TS SDK `tsc` + `vitest`, Dashboard `tsc` + `vitest` + `next build`, `npm audit --omit=dev --audit-level=critical`.
     - `container-hardening-ci`: build 3 Dockerfile produksi, verifikasi non-root UID `65532` & ketiadaan shell pada image Rust distroless, serta pemindaian kerentanan **Trivy** (`CRITICAL,HIGH`).
7. **Dokumentasi Operasional Produksi:**
   - `docs/security/incident-runbook.md` (SOP langkah-demi-langkah: Global Emergency Pause, Pause Kontrak via Safe Multisig, Rotasi Relayer Terkompromi, Pembekuan Agen, dan Rekonsiliasi DLQ).
   - `docs/security/mainnet-launch-checklist.md` (Go/No-Go checklist pra-launch Base Mainnet Capped Beta).
   - `docs/prd/STATUS.md` diperbarui ke status keseluruhan proyek **PRODUCTION READY (Capped Beta)**.
8. **Target `Makefile` & Verifikasi End-to-End Fase 6 (`make e2e-phase6`):**
   - Target `docker-build-prod`, `monitor-test`, `e2e-phase6` untuk membuktikan seluruh fitur produksi secara lokal (termasuk build image produksi, verifikasi non-root/read-only, Capped Beta guardrails + Global Pause, Mock KMS Signer settlement ke Anvil, Prometheus `/metrics`, dan Watchdog alert delivery ke mock webhook).

### Out-of-Scope (JANGAN Dikerjakan Secara Otomatis)

- Eksekusi transaksi *broadcast* nyata menggunakan dana/ETH sungguhan ke Base Mainnet (harus dieksekusi manual oleh pemilik proyek setelah meninjau `mainnet-launch-checklist.md` dan menyiapkan Safe Multisig + AWS KMS).
- Pembelian domain, provisioning VPS/cloud, atau penambahan secret produksi asli ke repositori.

---

## 3. Directory & File Additions

```text
pay402-platform/
├── .github/
│   └── workflows/
│       └── ci.yml                             # BARU: 4-job DevSecOps CI pipeline + Trivy + cargo-audit
├── contracts/
│   ├── script/
│   │   └── DeployBaseMainnet.s.sol            # BARU: Mainnet deploy script dengan Multisig Safe guards
│   └── test/
│       └── DeployBaseMainnet.t.sol            # BARU: Unit test validasi Multisig & chainId 8453
├── services/
│   ├── proxy/
│   │   └── src/
│   │       ├── metrics.rs                     # BARU: Internal Prometheus /metrics listener
│   │       └── lua/
│   │           ├── reserve_beta_cap.lua       # BARU: Atomic global beta cap + global pause check
│   │           └── rollback_beta_cap.lua      # BARU: Atomic idempotent rollback beta cap
│   └── settler/
│       └── src/
│           ├── signer.rs                      # Perluasan: AwsKmsSigner (SPKI, DER, low-s) + prod guard
│           └── metrics.rs                     # BARU: Internal Prometheus /metrics + /healthz listener
├── infra/
│   ├── docker/
│   │   ├── proxy.Dockerfile                   # BARU: Multi-stage distroless non-root (UID 65532)
│   │   ├── settler.Dockerfile                 # BARU: Multi-stage distroless non-root (UID 65532)
│   │   └── dashboard.Dockerfile               # BARU: Multi-stage Next.js standalone non-root
│   ├── caddy/
│   │   └── Caddyfile.example                  # BARU: TLS edge reverse proxy (blokir /metrics publik)
│   ├── monitor/
│   │   ├── watchdog.py                        # BARU: Anomaly & balance watchdog + Webhook alert
│   │   └── test_watchdog.py                   # BARU: Unit test semua 5 detektor & cooldown Redis
│   └── docker-compose.prod.yml                # BARU: Network-isolated, read-only, cap_drop ALL stack
├── tests/
│   └── scripts/
│       └── e2e-phase6.sh                      # BARU: End-to-end verification Fase 6 (prod readiness)
└── docs/
    └── security/
        ├── incident-runbook.md                # BARU: SOP penanganan insiden keamanan & DLQ
        └── mainnet-launch-checklist.md        # BARU: Go/No-Go checklist Base Mainnet Capped Beta
```

---

## 4. Technical & Security Requirements

### 4.1 Capped Beta & Global Pause Enforcement

- `reserve_beta_cap.lua` memeriksa secara atomik:
  1. Jika `GET fw:global:paused == "1"` -> return `{-1, "GATEWAY_PAUSED"}` (HTTP `503`).
  2. Jika `global_daily_cap > 0`: baca `current = tonumber(GET fw:beta:global_daily:{UTC_DATE} or "0")`; jika `current + amount > global_daily_cap` -> return `{-2, "BETA_GLOBAL_DAILY_CAP_EXCEEDED"}` (HTTP `403`).
  3. Commit: `INCRBY fw:beta:global_daily:{UTC_DATE} amount` + `EXPIRE 90000`, return `{1, remaining}`.
- Jika pengecekan firewall agen (`reserve_and_check.lua`) gagal setelah beta cap terpotong, atau jika *upstream* gagal (`5xx`/timeout), panggil `rollback_beta_cap.lua` (idempoten via `fw:beta:rolledback:{request_id}`) sehingga kuota global tidak bocor.
- Pastikan nilai default pada lingkungan pengembangan/tes lokal (`.env.example` & skrip E2E Fase 2–5) tidak mematahkan tes yang sudah ada (mis. default `BETA_MAX_PER_TX_MICRO_USDC=10000000` dan `BETA_GLOBAL_DAILY_CAP_MICRO_USDC=500000000`, atau `0` saat `load-test`).

### 4.2 AWS KMS Signer (`services/settler/src/signer.rs`)

- Gunakan `k256` / `alloy` (tanpa menarik SDK AWS raksasa yang memperlambat kompilasi jika tidak perlu — penandatanganan AWS SigV4 ringan terhadap endpoint `kms.{region}.amazonaws.com` dengan `reqwest` atau crate minimal `aws-sigv4` jauh lebih ramping dan mudah diuji terhadap mock HTTP server lokal).
- Wajib lulus 4 properti kriptografi pada unit test & E2E mock KMS:
  1. Ekstraksi alamat EVM dari kunci publik DER SPKI `secp256k1` cocok 100% dengan kunci privat acuan.
  2. Decoding signature ASN.1 DER `(r, s)` menormalisasi `s > secp256k1::N / 2` menjadi `N - s` (*low-s* wajib).
  3. Penentuan recovery ID (`v` / `y_parity`) terverifikasi cocok dengan alamat EVM publik.
  4. Transaksi `PaymentSplitter.settle(...)` yang ditandatangani lewat **Mock KMS HTTP server** benar-benar diterima dan *settled* di Anvil lokal (`e2e-phase6.sh`).

### 4.3 Hardened Container Verification

- Ketiga image (`pay402-proxy:prod`, `pay402-settler:prod`, `pay402-dashboard:prod`) harus:
  - Dijalankan sebagai user non-root (`docker inspect --format '{{.Config.User}}'` mengembalikan `65532` atau `nonroot` / non-`0`).
  - Tidak menyertakan file `.env`, private key, atau folder `target/` / `.git/` di dalam layer image (`.dockerignore` ketat wajib dibuat di root repositori).
  - Image `pay402-proxy:prod` dan `pay402-settler:prod` berbasis distroless (tidak memiliki `/bin/sh` maupun `/bin/bash`).
  - Mampu menyala sehat pada mode `read_only: true` + `cap_drop: [ALL]` + `no-new-privileges:true`.

### 4.4 Watchdog & Alerting Security

- `infra/monitor/watchdog.py` membaca konfigurasi dari environment (`ALERT_WEBHOOK_URL`, `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`, `DISCORD_WEBHOOK_URL`, `ALERT_MIN_RELAYER_ETH_WEI`, `SPLITTER_ADDRESS`, `USDC_ADDRESS`, `RPC_URL`, `REDIS_URL`, `PROXY_HEALTH_URL`, `DASHBOARD_HEALTH_URL`).
- Jangan pernah mencetak URL webhook penuh atau `TELEGRAM_BOT_TOKEN` ke stdout/stderr.
- Pastikan mode `--once` keluar dengan exit code `0` bila semua sehat (atau mengirim alert dan keluar bersih sesuai flag `--fail-on-critical`).

---

## 5. Acceptance Criteria (Definition of Done)

Fase 6 dinyatakan **SELESAI** hanya jika seluruh verifikasi berikut lulus di terminal lokal:

1. **Rust Quality, KMS Unit Tests & Core Suite (`make check && make test`):**
   - `cargo fmt --all -- --check` dan `cargo clippy --workspace --all-targets -- -D warnings` lulus 0 error, 0 warning.
   - Seluruh unit test lulus 100%, termasuk: `AwsKmsSigner` (SPKI -> EVM address, DER decode, low-s normalization, mock KMS HTTP sign), penolakan `SETTLER_SIGNER_MODE=local_dev` saat `PAY402_ENV=production`, serta `reserve_beta_cap.lua` / `rollback_beta_cap.lua`.
2. **Smart Contract Mainnet Script & Audit (`make contracts-build && make contracts-test && make contracts-slither`):**
   - `DeployBaseMainnet.t.sol` lulus 100% (menolak EOA treasury/owner, menolak relayer == treasury, menolak chainId != 8453, sukses simulasi dengan Mock Safe pada chainId 8453).
   - Slither tetap **0 High & 0 Medium**.
3. **Watchdog Unit Tests (`make monitor-test`):**
   - `pytest infra/monitor/test_watchdog.py` lulus 100% mencakup seluruh 5 detektor anomali (low relayer ETH, non-zero splitter USDC, DLQ non-empty, beta cap >= 80%/100%, healthz down), format payload Telegram/Discord/Webhook, dan Redis cooldown deduplication.
4. **Hardened Production Docker Builds (`make docker-build-prod`):**
   - Berhasil membangun `pay402-proxy:prod`, `pay402-settler:prod`, dan `pay402-dashboard:prod`.
   - Verifikasi otomatis: semua container berjalan non-root (`UID != 0`), image Rust tidak memiliki `/bin/sh`, `.dockerignore` memblokir `.env`/`.git`, dan `docker compose -f infra/docker-compose.prod.yml config --quiet` valid tanpa error.
5. **Production Readiness E2E (`make e2e-phase6`):**
   Lulus 100% seluruh **6 skenario produksi** secara terotomasi terhadap Postgres + Redis + Anvil + Mock KMS + Mock Webhook:
   - **PROD-01 (Global Emergency Pause):** Set `fw:global:paused = "1"` -> rute berbayar langsung balas `503 GATEWAY_PAUSED` kurang dari 50 ms -> hapus key -> langsung kembali normal.
   - **PROD-02 (Capped Beta Per-Tx & Global Daily Cap):** Pembayaran di atas `BETA_MAX_PER_TX` ditolak `403 BETA_CAP_EXCEEDED`; pembayaran melewati `BETA_GLOBAL_DAILY_CAP` ditolak `403`; kegagalan upstream `500` me-rollback kuota global beta di Redis.
   - **PROD-03 (Production Guard & Mock AWS KMS Settlement):** `pay402-settler` dengan `PAY402_ENV=production` + `local_dev` menolak startup (exit non-zero); `pay402-settler` dengan `PAY402_ENV=production` + `aws_kms` (mengarah ke local Mock KMS HTTP server) berhasil menandatangani dan men-settle transaksi nyata di Anvil dengan saldo eksak (`provider +98.5%`, `treasury +1.5%`, `splitter == 0`).
   - **PROD-04 (Internal Prometheus Metrics):** `/metrics` pada port internal `proxy` dan `settler` mengembalikan counter `pay402_proxy_requests_total`, `pay402_proxy_beta_cap_blocks_total`, dan `pay402_settler_tx_total{outcome="settled"}` sesuai angka transaksi aktual.
   - **PROD-05 (Watchdog Anomaly Alerting):** Suntikkan pesan ke `stream:settlements:dlq` atau kirim 1 mikro-USDC langsung ke `PaymentSplitter` -> jalankan `watchdog.py --once` -> Mock Webhook menerima payload alert `CRITICAL` terstruktur, dan pemanggilan kedua dalam masa cooldown tidak mengirim alert duplikat.
   - **PROD-06 (Hardened Container Smoke Test):** Jalankan `pay402-proxy:prod` dengan `--read-only --cap-drop ALL --security-opt no-new-privileges:true` dan verifikasi `--healthcheck` mengembalikan status sehat (`exit 0`).
6. **Validasi CI Workflow & Dokumentasi:**
   - `.github/workflows/ci.yml` tervalidasi sintaks YAML bersih dan mencakup seluruh 4 job wajib.
   - `docs/security/incident-runbook.md` dan `docs/security/mainnet-launch-checklist.md` lengkap dan operasional.
7. **Regresi Total Fase 0–5 & Audit Invariant Final:**
   - `make sdk-python-test`, `make sdk-ts-test`, `make dashboard-check && make dashboard-test && make dashboard-build`, `make e2e-phase2`, `make e2e-phase3`, `make e2e-phase4`, `make security-test`, dan `make e2e-agent` seluruhnya tetap lulus 100%.
   - Audit grep final: 0 `RELAYER_PRIVATE_KEY` di `services/proxy/` & `apps/dashboard/`, 0 float uang di seluruh codebase, 0 secret/token terkomit, dan 0 proses background tertinggal.
   - `docs/prd/STATUS.md` diperbarui dengan status Fase 6 `DONE` dan status keseluruhan **PRODUCTION READY (Capped Beta)**.