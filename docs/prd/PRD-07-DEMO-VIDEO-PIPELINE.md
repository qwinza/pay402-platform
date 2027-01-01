# PRD-07: Pay402 90-Second Launch & Grant Demo Video Pipeline

## 1. Objective & Audience
Membangun pipeline otomatis berbasis kode (*programmatic video pipeline*) untuk menghasilkan video demo berdurasi **90 detik** bagi rilis **`v0.1.0-beta.2`** Pay402 tanpa rekaman layar manual yang rawan typo.

- **Audiens Utama:** Reviewer **Base Builder Grants**, developer AI Agent / MCP, dan audiens teknis di X & LinkedIn.
- **Pesan Inti:** Pay402 memungkinkan AI Agent membayar API & MCP secara otomatis lewat HTTP 402 (EIP-3009 USDC di Base) **tanpa risiko dompet terkuras** berkat *Atomic Redis Lua Wallet Firewall* dan *zero-custody process isolation*.
- **Format Konsumsi:** Wajib tetap jelas ditonton **tanpa suara (*mute-friendly*)** dengan *kinetic captions* & *callouts* berhuruf besar (karena mayoritas *feed* X/LinkedIn *autoplay* dalam kondisi bisu).

---

## 2. Deliverables & Spesifikasi Output
Semua artefak hasil render disimpan di `tools/demo-video/out/` (diabaikan oleh `.gitignore` agar biner besar tidak masuk ke Git):

| Artefak | Spesifikasi Teknis | Kegunaan |
| :--- | :--- | :--- |
| `pay402-demo-90s-1080p.mp4` | `1920x1080` (16:9), `30 fps`, durasi tepat `90.0s` (`2700` frames), H.264 (`libx264`), `yuv420p`, `+faststart`, bitrate `~4–6 Mbps`, ukuran `< 25 MB` | Upload native X, LinkedIn, YouTube, dan link Proposal Base Builder Grants |
| `pay402-demo-thumbnail.png` | `1920x1080` PNG tajam | Cover YouTube / thumbnail X & LinkedIn |
| `pay402-demo-contact-sheet.png` | Grid 3x2 berisi 6 *keyframe* (`05s`, `22s`, `45s`, `64s`, `78s`, `87s`) | QA visual cepat sebelum publikasi |

---

## 3. Arsitektur 2-Tahap (Hybrid Real-Evidence + Programmatic Render)

Pipeline diisolasi di folder **`tools/demo-video/`** agar tidak memengaruhi *workspace* Cargo, CI utama, maupun paket SDK.

### Tahap 1: Evidence Collector (`tools/demo-video/scripts/collect-evidence.mjs`)
Mengumpulkan data & bukti asli ke `tools/demo-video/src/data/evidence.json` serta aset visual ke `tools/demo-video/public/assets/`:
1. **Live / Deterministic Protocol Trace:**
   - Jika stack lokal Pay402 (`pay402-proxy` + Redis + mock upstream) sedang aktif atau bisa dinyalakan sementara, jalankan *real HTTP 402 -> EIP-3009 sign -> HTTP 200* dan *firewall block* lalu rekam *transcript* JSON/header aslinya.
   - Jika stack Docker tidak menyala saat render, jalankan tes integrasi SDK (`packages/sdk-python` / `packages/sdk-ts`) untuk menangkap respons & header `X-PAYMENT-REQUIRED`, `X-PAYMENT`, serta `LocalFirewallError` aktual (dilarang mengarang format header yang tidak sesuai kode aktual di repo).
2. **Real Web Screenshots (Playwright Headless Chromium, 1920x1080 @ 2x DPR):**
   - Tangkap *screenshot* halaman nyata:
     - `github-release.png`: `https://github.com/qwinza/pay402-platform/releases/tag/v0.1.0-beta.2`
     - `github-actions.png`: `https://github.com/qwinza/pay402-platform/actions`
     - `pypi-package.png`: `https://pypi.org/project/pay402-agent/0.1.0b2/`
     - `npm-package.png`: `https://www.npmjs.com/package/@pay402-agent/sdk`
     - `basescan-contract.png`: `https://sepolia.basescan.org/address/0x6d2Ba90D5bb071EB8143B9fcE2ad3894Bb316B9B#code`
     - `basescan-tx.png`: `https://sepolia.basescan.org/tx/0x3e2f062ade22aa3b1bbddccd1d9097387b3e64e49608b0b814774793f98e3498`
   - **Fallback Anti-Cloudflare:** Jika BaseScan/npm memblokir *headless browser* dengan halaman verifikasi bot/Cloudflare, skrip wajib mendeteksi teks tantangan (*"Just a moment"* / *"Checking your browser"*) dan menandai `fallback: true` di `evidence.json` sehingga Remotion merender komponen *On-Chain Proof Card* bergaya explorer yang menampilkan data terverifikasi dari rilis `v0.1.0-beta.2` (bukan halaman error Cloudflare!).
   - **Dashboard Capture:** Jika dashboard Next.js lokal (`apps/dashboard`) berjalan, tangkap *screenshot* tampilan **Kill-Switch**; jika tidak, render komponen *Interactive Dashboard Mockup* yang mereplikasi UI aktual `apps/dashboard` dari kode sumber repo.

### Tahap 2: Programmatic Video Composer (**Remotion** + **FFmpeg**)
- **Engine:** Remotion (`remotion`, `@remotion/cli`, React + TypeScript) di `tools/demo-video/`.
- **Audio (Opsional & Aman Hak Cipta):**
  - Mode default: tambahkan *subtle synthesized UI SFX* (bunyi klik/chime halus dari skrip Node/FFmpeg *sine-wave* prosedural pada transisi `402 -> 200` dan `BLOCKED`) + *ambient low-volume pulse* (atau *silent track* stereo `aac` agar kompatibel dengan semua platform upload yang mewajibkan *audio stream*).
- **Post-Processing (FFmpeg):**
  - Encode ulang atau pastikan output akhir memakai `-c:v libx264 -pix_fmt yuv420p -movflags +faststart -c:a aac -b:a 128k` agar 100% kompatibel dengan pemutar video X, LinkedIn, Safari, dan Chrome.

---

## 4. Frame-Accurate Shotlist (90 Detik / 2700 Frames @ 30 FPS)

| Scene | Waktu (Frames) | Visual Utama | Data Terverifikasi yang Ditampilkan | Lower-Third Caption |
| :--- | :--- | :--- | :--- | :--- |
| **Scene 1: Hook & Value Prop** | `0:00 – 0:12` (`0–360`) | Intro kinetik: judul **Pay402 `v0.1.0-beta.2`**, diagram arsitektur singkat (`AI Agent -> Rust Proxy -> Redis Lua Firewall -> Base PaymentSplitter`), diikuti pan halus `github-release.png`. | Non-custodial HTTP 402 (x402) Gateway + Agent Wallet Firewall on Base | *"Give AI agents spending power — without risking a wallet drain."* |
| **Scene 2: Live HTTP 402 -> 200 Flow** | `0:12 – 0:38` (`360–1140`) | Split-screen terminal animasi (kiri: `pay402-agent` Python/TS client, kanan: log `pay402-proxy`). Menunjukkan: (1) request awal -> **`402 Payment Required`** + header `X-PAYMENT-REQUIRED`, (2) auto-sign **EIP-3009** *off-chain*, (3) retry -> **`200 OK`** + `tx_hash`. Highlight badge latensi **`2.15 ms p95`**. | Real header/payload schema dari SDK & `pay402-proxy`; `2.15 ms p95 overhead`, `107k k6 req`, `0% 5xx` | *"Auto-negotiates HTTP 402 with stateless EIP-3009 USDC signing. 2.15 ms p95 overhead."* |
| **Scene 3: Atomic Wallet Firewall & Kill-Switch** | `0:38 – 0:58` (`1140–1740`) | Split-screen: kiri **Operator Dashboard** (per-call cap, daily cap, tombol **KILL-SWITCH** berubah dari hijau ke merah menyala), kanan terminal agen terkena simulasi *prompt-injection / runaway loop* -> langsung ditolak **`403 BLOCKED`** / `LocalFirewallError` dalam `< 1 ms`. | `100-way replay: 1/99 blocked`; `100-way TOCTOU drain: 5/95 blocked`; Redis Lua atomic enforcement | *"Atomic Redis Lua firewall & instant Kill-Switch stop runaway loops before funds leave."* |
| **Scene 4: Verified Base Sepolia Settlement** | `0:58 – 1:16` (`1740–2280`) | Tampilan kontrak terverifikasi & transaksi canary di Base Sepolia (screenshot asli atau Verified On-Chain Card), dengan animasi alur pembagian dana (`$0.10 / 100,000 micro-USDC`). | Contract: `0x6d2Ba90D...B316B9B`; Tx: `0x3e2f062a...3498`; Split: Payer `-100,000`, Provider `+98,500 (98.5%)`, Treasury `+1,500 (1.5%)`, Residual `0` | *"Stateless on-chain settlement on Base Sepolia: 98.5% provider, 1.5% treasury, zero custody."* |
| **Scene 5: DevSecOps Proof & Install CTA** | `1:16 – 1:30` (`2280–2700`) | Grid *security proof* (CI hijau + metrik audit), lalu transisi ke layar penutup bersih dengan kotak perintah install PyPI & npm + URL GitHub. | Slither `0H/0M/0L` · 31 Foundry · 62 Rust + 12,500 proptest · 33 SDK tests (21 Py / 12 TS) · Distroless UID `65532` · 0 HIGH/CRIT Trivy CVEs<br>`pip install "pay402-agent==0.1.0b2"`<br>`npm install @pay402-agent/sdk`<br>`github.com/qwinza/pay402-platform` | *"Open source & live today on PyPI and npm. Built for AI agents on Base."* |

---

## 5. Sistem Desain Visual
- **Tema:** Dark Mode Engineering (`#0A0D14` background, `#111827` surface cards, `#1F2937` subtle borders).
- **Aksen Warna:**
  - Base Blue: `#0052FF` (highlight utama, judul, progres bar)
  - Success Emerald: `#10B981` (`200 OK`, CI hijau, settlement sukses)
  - Alert Crimson: `#EF4444` (`402/403`, Kill-Switch aktif, serangan diblokir)
  - Warning Amber: `#F59E0B` (`HTTP 402` challenge badge)
- **Tipografi:** Sans-serif modern (`Inter` / system sans) untuk judul & *caption* (ukuran minimal `34px` untuk *lower-third* agar terbaca di layar HP), Monospace (`JetBrains Mono` / `SF Mono` / `Menlo`, minimal `22px`) untuk terminal & alamat kontrak.
- **Safe Area:** Padding tepi minimal `64px` (kiri/kanan/atas) dan `72px` bawah agar *caption* tidak tertutup kontrol pemutar video X/YouTube.

---

## 6. Batasan Keamanan & Kebersihan Repositori
1. **Zero Secret Leakage:** Dilarang keras menampilkan `.env`, private key asli, API key, atau kredensial AWS/KMS di log terminal maupun *screenshot*. Alamat dompet uji hanya boleh menggunakan alamat publik Sepolia yang sudah terbit di *release notes* atau alamat uji standar Anvil/mock.
2. **Isolasi CI:** `tools/demo-video/` tidak boleh merusak `make check`, `cargo test`, `pytest`, maupun workflow `.github/workflows/publish-sdks.yml`.
3. **Git Hygiene:** Tambahkan `tools/demo-video/out/`, `tools/demo-video/node_modules/`, dan `tools/demo-video/public/assets/*.png` (jika besar) ke `.gitignore` agar hanya kode generator & PRD yang masuk ke Git.

---

## 7. Kriteria Penerimaan (Acceptance Criteria)
- [ ] `docs/prd/PRD-07-DEMO-VIDEO-PIPELINE.md` tersimpan di repo (mengikuti tata letak kanonis `docs/prd/PRD-XX-*.md`).
- [ ] `tools/demo-video/out/pay402-demo-90s-1080p.mp4` berhasil di-render tanpa error.
- [ ] Verifikasi `ffprobe`: resolusi `1920x1080`, `30 fps`, durasi `89.5–90.5s`, codec `h264 (yuv420p)`, audio stream valid (`aac`), ukuran `< 25 MB`.
- [ ] `pay402-demo-thumbnail.png` dan `pay402-demo-contact-sheet.png` terbuat dan tidak memuat halaman error Cloudflare, teks terpotong, atau frame kosong/hitam.
- [ ] `make check` dan `git status` bersih (tidak ada file `.mp4` atau `node_modules` yang ter-track).
