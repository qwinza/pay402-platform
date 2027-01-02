# PRD-08: Facilitator-Agnostic SDK Firewall & 5-Minute Zero-Infra Quickstart

## 1. Objective & Scope
Menyediakan mode **standalone / facilitator-agnostic** pada `LocalWalletFirewall` di **`packages/sdk-python`** (`pay402-agent`) dan **`packages/sdk-ts`** (`@pay402-agent/sdk`) sebagai persiapan rilis **`v0.1.0-beta.3`**, lengkap dengan dua contoh *zero-infra quickstart* di `examples/`.

- **In-Scope:**
  - Mode `agnostic` pada `LocalWalletFirewall` + wrapper siap pakai `Pay402FirewallClient` (dan helper `createFirewallFetch` di TypeScript) untuk membungkus `httpx` / `fetch` ke endpoint HTTP 402 pihak ketiga mana pun tanpa `pay402-proxy` maupun Redis.
  - Normalisasi parsing challenge HTTP 402 (`X-PAYMENT-REQUIRED` milik Pay402 dan format x402 standar `PAYMENT-REQUIRED` / JSON body `accepts[]`).
  - Mekanisme *local audit hook* (`on_decision` / `onDecision`), *local kill-switch* (`freeze()` / `PAY402_KILL_SWITCH=1`), dan penyimpanan *local spend state* (in-memory default + opsi file JSON persisten atomik).
  - Contoh quickstart mandiri di `examples/standalone-firewall-python/quickstart.py` dan `examples/standalone-firewall-ts/quickstart.ts`.
  - Unit test komprehensif di Python (`pytest`) dan TypeScript (`vitest`).
- **Out-of-Scope (Tidak Diubah):**
  - Smart contract (`contracts/`), `services/proxy/`, `services/settler/`, dan `apps/dashboard/`.
  - Version bump dan push tag rilis `v0.1.0-beta.3` (dilakukan pada Fase 11).
  - **Backward Compatibility:** 100% kompatibel dengan API `v0.1.0-beta.2` (`Pay402AgentClient`, `LocalWalletFirewall`, `PaymentChallenge`, dan signature yang sudah ada tetap berfungsi tanpa perubahan perilaku default).

---

## 2. Operating Modes & Downgrade Prevention

| Mode | Default Di | Format Challenge yang Diterima | Proteksi Kriptografis |
| :--- | :--- | :--- | :--- |
| **`gateway`** | `LocalWalletFirewall`, `Pay402AgentClient` | Hanya `pay402-v1` (`X-PAYMENT-REQUIRED`) | Wajib verifikasi `requestHash`, `feeBps <= 500`, `validBefore <= now + 120s`, dan `PaymentSplitter.computeNonce`. Challenge x402 generik ditolak (`UNSUPPORTED_PROTOCOL_VERSION`) untuk mencegah *downgrade attack*. |
| **`agnostic`** | `Pay402FirewallClient`, `createFirewallFetch` | `pay402-v1` **DAN** x402 standar (`scheme == "exact"`, EIP-3009 USDC) | Untuk `pay402-v1`, seluruh validasi `requestHash` & `computeNonce` tetap wajib. Untuk x402 generik, seluruh proteksi pre-sign lokal (domain/SSRF, chain/asset, cap, daily limit, loop breaker, kill-switch, window `<= 120s`, low-s) wajib lulus sebelum private key disentuh. |

---

## 3. Normalized HTTP 402 Challenge Parsing

Urutan presedensi pembacaan challenge pada respons HTTP `402` (seluruh sumber dibatasi maksimum `16 KiB` / `16,384` byte):

1. Header `X-PAYMENT-REQUIRED` (Pay402 `pay402-v1`, atau x402 jika payload bukan `pay402-v1`).
2. Header `PAYMENT-REQUIRED` (x402 v2 Base64 JSON atau JSON mentah).
3. Body JSON HTTP `402` dengan array `accepts[]` (x402 v1) atau objek *accept* tunggal dengan field `scheme`.

### Normalisasi Jaringan & Chain ID
| Nilai Input `network` | Normalized `network` | `chain_id` / `chainId` | Default Circle USDC |
| :--- | :--- | :--- | :--- |
| `"base"`, `"base-mainnet"`, `"eip155:8453"` | `"base"` | `8453` | `0x833589fcd6edb6e08f4c7c32d4f71b54bda02913` |
| `"base-sepolia"`, `"eip155:84532"` | `"base-sepolia"` | `84532` | `0x036cbd53842c5426634e7929541ec2318f3dcf7e` |
| `"eip155:<digits>"` | `"eip155:<digits>"` | `<digits>` | Wajib dikonfigurasi via `allowed_assets` |

### Validasi Payload & Signing Header Mapping
- **Zero Floating-Point:** Field `amount` / `maxAmountRequired` wajib berupa integer non-negatif (`int` di Python / `bigint` di TypeScript) atau string digit desimal murni `^\d+$`. Nilai desimal/float, negatif, boolean, atau notasi ilmiah ditolak.
- **Scheme Exact Only:** Hanya kandidat dengan `scheme == "exact"` yang diterima (`UNSUPPORTED_PAYMENT_SCHEME` jika tidak ada).
- **Pemilihan Kandidat Multi-Accept:** Jika `accepts[]` berisi banyak opsi, SDK memilih kandidat `exact` pertama yang cocok dengan `allowed_chain_ids` dan `allowed_assets`. Jika tidak ada yang cocok, kandidat `exact` pertama dikembalikan ke firewall agar alasan penolakan (`CHAIN_NOT_ALLOWED` / `ASSET_NOT_ALLOWED`) tercatat deterministik di `on_decision`.
- **EIP-3009 `ReceiveWithAuthorization`:** Jendela otorisasi dibatasi `validBefore - validAfter <= 120s` dengan normalisasi *low-s* sesuai ECDSA.
  - Format `pay402-v1`: dikirim lewat header `X-PAYMENT`.
  - Format x402 v1 (body `accepts[]` atau `x402Version == 1`): dikirim lewat header `X-PAYMENT`.
  - Format x402 v2 (`PAYMENT-REQUIRED` header atau `x402Version >= 2`): dikirim lewat header `PAYMENT-SIGNATURE`.
- **Parsing Receipt:** Memeriksa `X-PAYMENT-RESPONSE` lalu `PAYMENT-RESPONSE` untuk mengekstrak metadata settlement (`txHash` / `transaction`, `network`, `payer`, `status`).

---

## 4. Deterministic Pre-Sign Protections (5 Layers)

Seluruh pemeriksaan dieksekusi **sebelum** fungsi signer mengakses private key:

1. **Domain Allowlist & SSRF-Safe Scheme/IP Check:**
   - Hanya skema `http`/`https` yang diizinkan (`INSECURE_SCHEME`).
   - Literal IP private (`10/8`, `172.16/12`, `192.168/16`, ULA IPv6), link-local/metadata (`169.254.0.0/16` termasuk `169.254.169.254`), unspecified (`0.0.0.0`/`::`), multicast, reserved, serta *IPv4-mapped IPv6* (`::ffff:...`) diblokir (`SSRF_BLOCKED`) bahkan saat `allow_any_domain=True`.
   - Mode `agnostic` mewajibkan `https://` kecuali `allow_insecure_localhost=True` (khusus loopback `localhost`, `127.0.0.1`, `::1`).
   - HTTP auto-redirect dimatikan (`follow_redirects=False` di Python, `redirect: "manual"` di TypeScript).
2. **Chain ID & Asset Validation:**
   - Hanya mengizinkan `chain_id` dan alamat kontrak USDC dalam allowlist (default `agnostic`: Base `8453` & Base Sepolia `84532` dengan alamat Circle USDC resmi).
   - Menolak *cross-chain USDC mismatch* (mis. USDC Base Sepolia di-challenge pada chain `8453`) saat `allow_any_asset=False`.
3. **Spending Caps & Loop Circuit Breaker:**
   - Batas per transaksi: `max_per_call_micro_usdc` / `maxPerCallMicroUsdc` (`MAX_PER_CALL_EXCEEDED`).
   - Batas sesi: `session_budget_micro` / `sessionBudgetMicro` (`SESSION_BUDGET_EXCEEDED`).
   - Batas harian UTC: `daily_limit_micro_usdc` / `dailyLimitMicroUsdc` (`DAILY_LIMIT_EXCEEDED`).
   - Loop breaker jendela geser `10s`: mendeteksi request identik (`(url, request_hash)`) berulang dan memblokir dengan `LOCAL_LOOP_DETECTED`.
4. **Local Kill-Switch:**
   - `firewall.freeze(reason)` / `firewall.unfreeze()` dan env var `PAY402_KILL_SWITCH=1` (juga `true`/`yes`/`on`).
   - Langsung memblokir sebelum HTTP/signing dengan `LocalFirewallError("KILL_SWITCH_ACTIVE", ...)`.
5. **Local Audit Hook (`on_decision` / `onDecision`):**
   - Setiap keputusan pre-sign memancarkan **tepat satu** event terstruktur:
     - `timestamp` (UTC ISO-8601), `timestamp_ms` / `timestampMs`
     - `url`
     - `amount_micro_usdc` / `amountMicroUsdc` (`int` / `bigint`)
     - `decision`: `"ALLOW"` | `"BLOCKED"`
     - `reason` (mis. `"OK"`, `"MAX_PER_CALL_EXCEEDED"`, `"KILL_SWITCH_ACTIVE"`, `"DOMAIN_NOT_ALLOWED"`, `"SSRF_BLOCKED"`)
     - `network`, `chain_id` / `chainId`, `asset`, `request_hash` / `requestHash`
   - Dilarang menyertakan private key, `X-PAYMENT`, `PAYMENT-SIGNATURE`, maupun `X-AGENT-POLICY-KEY` di event.
   - Jika callback `on_decision` melempar exception pada keputusan `ALLOW`, reservasi anggaran di-rollback secara atomik (*fail-closed*). Pada keputusan `BLOCKED`, exception logger diredam agar error keamanan asli tetap dilempar.

---

## 5. Local Spend State Persistence

- **Default:** `InMemorySpendStore` (pengeluaran per tanggal UTC `YYYY-MM-DD` di memori proses).
- **Opsional Persisten:** `JsonFileSpendStore` diaktifkan melalui `state_file` (Python) / `stateFile` (TypeScript).
  - Format JSON (nilai moneter disimpan sebagai string desimal integer agar bebas presisi float):
    ```json
    {
      "version": 1,
      "dailySpentMicroUsdc": {
        "2027-01-03": "1000000"
      },
      "updatedAt": "2027-01-03T01:52:20.000Z"
    }
    ```
  - Penulisan **atomik** melalui file sementara di direktori yang sama + `chmod 0600` + `os.replace` / `renameSync`.
  - **Fail-closed:** Jika file ada namun rusak/JSON invalid/memuat nilai non-integer, constructor langsung melempar `LocalFirewallError("STATE_STORE_CORRUPT", ...)`.
  - **Rollback & Rollover:** Rollback (`502`/`504`/block/error signer) mengurangi spend hari UTC terkait secara idempoten dan menulis ulang state. Pergantian hari UTC otomatis mereset pengeluaran ke `0`.

---

## 6. Zero-Infra Quickstart Examples

- `examples/standalone-firewall-python/quickstart.py` — file tunggal lengkap dengan mock x402 server lokal (`127.0.0.1:0`), `< 25` baris kode inti firewall, memperlihatkan 1 request lolos (`ALLOW`, `200 OK`), 1 request diblokir melebihi `max_per_call_micro_usdc`, dan 1 request diblokir oleh `client.freeze()`.
- `examples/standalone-firewall-ts/quickstart.ts` — skenario identik untuk TypeScript dengan `node:http` mock server lokal, `< 25` baris kode inti firewall.

---

## 7. Acceptance Criteria

- [x] `docs/prd/PRD-08-AGNOSTIC-SDK-FIREWALL.md` terdokumentasi mengikuti konvensi monorepo.
- [x] Seluruh unit test Python (`make sdk-python-test`) lulus mencakup: x402 v1/v2 & Pay402 `X-PAYMENT-REQUIRED`, downgrade guard, domain/SSRF/scheme check, chain/asset validation, persistent daily cap + rollback + fail-closed corrupt state, loop breaker, Kill-Switch (`freeze()` & `PAY402_KILL_SWITCH=1`), dan callback `on_decision`.
- [x] Seluruh unit test & build TypeScript (`make sdk-ts-test`) lulus dengan strict `tsc` 0 error dan build `dist/` bersih.
- [x] Kedua quickstart (`quickstart.py` dan `quickstart.ts`) berjalan tanpa error dan keluar dengan kode `0`.
- [x] `make check` lulus (0 warnings/errors), `contracts/` & `services/proxy/` tidak berubah, versi SDK tidak di-bump, dan invariant zero-float serta process isolation tetap terjaga.
- [x] `docs/prd/STATUS.md` diperbarui mencatat penyelesaian Fase 8 (`PRD-08`).

