# AGENTS.md — Pay402 Gateway & Agent Wallet Firewall

Dokumen ini adalah aturan permanen proyek. Setiap AI Coding Agent (termasuk Antigravity) WAJIB membaca file ini dan file `docs/prd/PRD-XX-*.md` yang diminta sebelum menulis atau mengubah kode apa pun.

## 1. Architecture & Security Invariants (NON-NEGOTIABLE)

1. **Zero Floating-Point for Money:** Semua nilai mata uang WAJIB menggunakan satuan integer mikro-USDC (`1 USDC = 1_000_000`). Di Rust gunakan newtype `MicroUsdc(u64)`, di PostgreSQL gunakan `BIGINT`, di Solidity gunakan `uint256`. DILARANG keras menggunakan `f32`, `f64`, `float`, atau `DOUBLE` untuk uang atau perhitungan fee.
2. **Strict Process Isolation:** `services/proxy` adalah public data plane dan TIDAK BOLEH pernah membaca, menyimpan, atau memiliki akses ke private key relayer maupun KMS signing key. Hanya `services/settler` yang berinteraksi dengan relayer signer.
3. **EIP-3009 Only (`receiveWithAuthorization`):** Kontrak settlement hanya boleh menggunakan `receiveWithAuthorization` (bukan `transferWithAuthorization` atau `approve` permanen) dan harus stateless (zero USDC balance at rest).
4. **Atomic Firewall Enforcement:** Seluruh validasi kill-switch, nonce anti-replay, loop detection, dan pemotongan kuota harian di Redis WAJIB dieksekusi secara atomik dalam Redis Lua Script (dilarang GET-then-SET terpisah).
5. **SSRF Defense:** Koneksi keluar dari proxy ke `upstream_url` wajib memvalidasi hasil DNS di level IP dan memblokir seluruh loopback, private CIDR, link-local, metadata IP (`169.254.169.254`), dan IPv6-mapped private IP. Matikan HTTP auto-redirect.
6. **Header & Secret Hygiene:** Jangan pernah log `X-PAYMENT` mentah, `X-AGENT-POLICY-KEY`, atau private key. Strip seluruh header sensitif sebelum meneruskan request ke upstream. Dilarang hardcode secret atau commit file `.env`.
7. **Append-Only Audit Trail:** Tabel `payment_ledger` dan `audit_events` hanya boleh menerima `INSERT` dari aplikasi (tidak ada mutasi destruktif pada histori finansial).

## 2. Engineering Standards

- **Scope Discipline:** Kerjakan HANYA yang tercantum di bagian `In-Scope` pada PRD aktif. Jangan membuat implementasi prematur untuk fase berikutnya.
- **Fail Closed:** Jika Redis tidak dapat dijangkau, verifikasi gagal, atau policy tidak ditemukan, sistem wajib menolak request (`403`/`503`), bukan membiarkan lewat.
- **Verification First:** Sebuah tugas belum dianggap selesai sebelum seluruh perintah di bagian `Acceptance Criteria` pada PRD lulus tanpa error dan tanpa warning kritis.
- **Status Tracking:** Setelah seluruh verifikasi lulus, perbarui `docs/prd/STATUS.md` dengan ringkasan file yang dibuat dan output tes.