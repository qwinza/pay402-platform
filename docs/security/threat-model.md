# Threat Model & Security Invariants (Phase 0 Baseline)

- **Authoritative Invariants:** `AGENTS.md`
- **Scope:** Phase 0 Foundation (`PRD-00-INFRASTRUCTURE-FOUNDATION.md`)

## Core Invariants & Phase 0 Controls

| # | Invariant | Threat Mitigated | Phase 0 Control |
| --- | --- | --- | --- |
| 1 | Zero floating-point for money | Rounding drift, dust loss, fee bypass | `MicroUsdc(u64)` newtype with `u128` `split_fee` (`MAX_FEE_BPS = 500`), PostgreSQL `BIGINT` with `CHECK` constraints, no `f32`/`f64`. |
| 2 | Strict process isolation | Key exfiltration from internet-facing proxy | `services/proxy` never reads or stores `RELAYER_PRIVATE_KEY`. Only `services/settler` reads it (redacted in `Debug`). Restricted DB roles (`pay402_proxy`, `pay402_settler`, `pay402_dashboard`). |
| 3 | EIP-3009 only (`receiveWithAuthorization`) | Unlimited ERC-20 approvals, residual balance drain | Wire types model `Eip3009Authorization` (`from`, `to`, `value`, `validAfter`, `validBefore`, `nonce`). Contract enforced in Phase 1. |
| 4 | Atomic firewall enforcement | Race-condition quota bypass, replay attacks | Redis 7 runs with AOF enabled; `payment_ledger.nonce` is `UNIQUE`. Atomic Lua script enforcement implemented in Phase 3. |
| 5 | SSRF defense | Internal network pivot / IMDS theft | Outbound proxy HTTP client not yet implemented (Phase 2). Local Docker ports bind strictly to `127.0.0.1`. |
| 6 | Header & secret hygiene | Credential/signature leakage in logs or git | `.gitignore` blocks `.env*`, `*.key`, `*.pem`. Custom `Debug` redacts `signature` and `relayer_private_key`. 16 KB cap on Base64 headers prevents memory exhaustion. |
| 7 | Append-only audit trail | Financial history tampering | `pay402_proxy`, `pay402_settler`, and `pay402_dashboard` roles do not receive `DELETE`/`TRUNCATE` on `payment_ledger` or `audit_events`. |

## Fail-Closed Parsing Controls

- `decode_base64_json` enforces the 16 KB cap *prior* to decoding and again on decoded output.
- `classify_mcp_payload` rejects JSON-RPC batch arrays, non-object payloads, invalid `jsonrpc` versions, blank tool names, and unknown methods.
- Database schema enforces regex constraints on EVM addresses (`^0x[0-9a-fA-F]{40}$`), SHA-256 policy key hashes (`^[0-9a-fA-F]{64}$`), and 32-byte hex values (`nonce`, `request_hash`, `tx_hash`).

