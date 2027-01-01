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
| **Scene 1: Hook & Value Prop** | `0:00 – 0:12` (`0–360`) | Layout editorial asimetris 12 kolom (`Pay402` + subjudul singkat), diagram alur horizontal 4 node persegi tajam `1px` border dengan garis SVG presisi (`AI Agent` → `Rust Proxy` → `Redis Lua Firewall` → `Base PaymentSplitter`), diikuti `github-release.png` dalam frame browser minimal dengan zoom halus (`1.00 → 1.03`) pada `0:07–0:12`. | Non-custodial HTTP 402 Gateway & Wallet Firewall on Base (`v0.1.0-beta.2`) | *"Give AI agents spending power — without risking a wallet drain."* |
| **Scene 2: Live HTTP 402 -> 200 Flow** | `0:12 – 0:38` (`360–1140`) | Satu panel terminal editorial 2 kolom dipisah hairline vertikal `1px` tanpa traffic-light dots (`sdk / pay402-agent` dan `edge / pay402-proxy`). Syntax highlighting monokrom ketat (sorot hanya `402`, `EIP-3009`, `200 OK`). Strip metrik tipografis 1 baris di bawah tanpa kotak. | `2.15 ms` p95 proxy overhead · `107,000` k6 requests · `0.00%` 5xx errors | *"Auto-negotiates HTTP 402 with stateless EIP-3009 USDC signing. 2.15 ms p95 overhead."* |
| **Scene 3: Atomic Wallet Firewall & Kill-Switch** | `0:38 – 0:58` (`1140–1740`) | Split 45/55: kiri control plane monokrom tajam (`research-agent-prod`, bar anggaran `$4.00 / $10.00`, limit per-call `$1.00`, sakelar **Emergency Kill-Switch** berubah solid `#EF4444` tepat pada `0:43` tanpa kedip/glow), kanan stream log monospace berkolom sejajar terpotong tajam pada `403 FIREWALL_POLICY_BLOCKED · KILL_SWITCH_ACTIVE (< 1 ms)` dan `LocalFirewallError`. | `99 / 100 Replay Blocked` · `95 / 100 TOCTOU Blocked` · `Atomic Redis Lua` | *"Atomic Redis Lua firewall & instant Kill-Switch stop runaway loops before funds leave."* |
| **Scene 4: Verified Base Sepolia Settlement** | `0:58 – 1:16` (`1740–2280`) | **Settlement Receipt / Ledger** bergaya Stripe/Paradigm: metadata kontrak terverifikasi di header, bar proporsi datar 2 warna (Base Blue `#0052FF` provider, `#52525B` treasury), dan tabel akuntansi presisi `tabular-nums`. | Contract: `0x6d2Ba90D...B316B9B`; Tx: `0x3e2f062a...3498`; Payer `-100,000 µUSDC` (`-$0.10`), Provider `+98,500 µUSDC` (`98.5%`), Treasury `+1,500 µUSDC` (`1.5%`), Residual `0 µUSDC` | *"Stateless on-chain settlement on Base Sepolia: 98.5% provider, 1.5% treasury, zero custody."* |
| **Scene 5: DevSecOps Proof & Install CTA** | `1:16 – 1:30` (`2280–2700`) | `1:16–1:22`: Tabel Verifikasi / Audit Spec Sheet monograf 2 kolom dengan hairline horizontal `1px` (tanpa kartu/badge `PASS`). `1:22–1:30`: Outro minimal (`Pay402`, `v0.1.0-beta.2`, dua command block `$` bersih, URL GitHub). | Slither `0 High / 0 Medium / 0 Low` · Foundry `31 passed` · Rust `62 unit + 12,500 fuzz cases` · SDK `33 passed (21 Python · 12 TS)` · Distroless `UID 65532` (`0 HIGH / CRITICAL Trivy CVEs`)<br>`pip install "pay402-agent==0.1.0b2"`<br>`npm install @pay402-agent/sdk`<br>`github.com/qwinza/pay402-platform` | *"Open source & live today on PyPI and npm. Built for AI agents on Base."* |

---

## 5. Sistem Desain Visual (Editorial Swiss Infrastructure)
- **Estetika Referensi:** Vercel, Linear, Stripe, dan Coinbase Developer Platform / Base — monokrom presisi, tinggi *whitespace* (minimal 35–40% area frame kosong bersih).
- **Aturan Anti-AI-Slop (Wajib):** Dilarang menggunakan *radial/mesh gradient glow* di background, `box-shadow` neon, border berwarna-warni pada kartu, *glassmorphism/blur*, badge pill berulang (`PASS`, `VERIFIED`, dll.), dekorasi 3 titik *traffic-light* macOS, dan emoji/ikon generik.
- **Palet Monokrom Ketat + 1 Aksen Primer:**
  - Canvas utama: matte obsidian `#09090B` dengan grid garis tipis `64px` (`rgba(255,255,255,0.035)`).
  - Surface panel: `#111113`, border tipis `1px solid #27272A`, `border-radius: 6px` maksimal.
  - Tipografi: `#FAFAFA` (primer), `#E4E4E7` (subtitle/kode), `#A1A1AA` (sekunder), `#71717A` (metadata), `#52525B` (dim).
  - Aksen primer tunggal: **Base Blue `#0052FF`** (dipakai hemat hanya untuk progress bar `2px` di tepi atas, sorotan `EIP-3009`, bar proporsi provider, dan node aktif).
  - Warna status semantik (hanya pada state transition nyata): Emerald `#22C55E` (`200 OK` / `SETTLED`), Vermilion `#EF4444` (`KILL-SWITCH` aktif & `403 BLOCKED`), Amber `#F59E0B` (kode status `402`).
- **Tipografi Editorial (`@remotion/google-fonts`):**
  - Display & UI: **`Inter`** (`400/500/600/700`), *display headline* dengan *tight tracking* (`letter-spacing: -0.035em` sampai `-0.04em`, `line-height: 1.03–1.05`).
  - Terminal, metrik, angka, dan alamat: **`JetBrains Mono`** (`400/500/600/700`), semua angka/latensi/micro-USDC wajib `font-variant-numeric: tabular-nums`.
- **Chrome Minimal:**
  - Tanpa navbar atas permanen dan tanpa kotak lower-third berbingkai.
  - Progress bar tipis **`2px`** di tepi paling atas (`#0052FF` di atas `#18181B`).
  - Penanda bab minimal pojok kiri atas (`01 — ARCHITECTURE`, `13px` uppercase mono `#71717A`, `letter-spacing: 0.12em`).
  - Subtitle editorial polos tanpa kotak/border di area bawah (`bottom: 56px`, `26px` `#E4E4E7`).
- **Motion Presisi:** *Easing* `cubic-bezier(0.16, 1, 0.3, 1)` (expo-out) dan spring teredam kritis (`damping: 200`, tanpa memantul).
- **Safe Area:** Margin horizontal `88px`, area konten `top: 96px` hingga `bottom: 120px`, subtitle `bottom: 56px`.
- **Thumbnail (`1920x1080`):** Komposisi editorial 2 kolom (kiri 58% headline + subline; kanan 42% panel protokol monokrom terpotong presisi di tepi kanan dengan trace `402` → `EIP-3009` → `200 OK · 2.15 ms` dan blok `KILL-SWITCH · 95 / 100 BLOCKED`), plus footer strip 4 metrik ber-hairline atas (`2.15 ms`, **`95 / 100` TOCTOU attacks blocked**, `0 Findings`, `98.5 / 1.5 / 0`).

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
