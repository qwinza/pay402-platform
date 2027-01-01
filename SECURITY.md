# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` / `main` | Yes |

Only the latest release on `main` receives security fixes.

## Reporting a Vulnerability (Responsible Disclosure)

**Do not open a public GitHub issue for security vulnerabilities.**

Please submit vulnerability reports privately through **GitHub Security Advisories** (**Security** tab -> **Report a vulnerability** on this repository).

### Response Targets

- **Acknowledgement:** within **48 hours** of receipt.
- **Triage & severity assessment:** within **5 business days**.
- **Coordinated disclosure:** public disclosure is scheduled only after a fix is implemented, verified, and released.

### What to Include

- Affected component and commit hash / version.
- Minimal reproduction steps or proof-of-concept (do not target mainnet funds or live user traffic).
- Concrete security impact (for example: fund theft/misrouting, fee-cap bypass, proxy/settler isolation breach, Redis Lua firewall bypass, SSRF, replay, or secret leakage).
- Suggested remediation, if any.

## In-Scope Components

| Component | Path | Focus Areas |
| --- | --- | --- |
| Settlement Smart Contract | `contracts/src/PaymentSplitter.sol` | EIP-3009 `receiveWithAuthorization` enforcement, fee cap (`MAX_FEE_BPS = 500`), zero balance at rest, nonce binding, access control |
| Public Data-Plane Proxy | `services/proxy/` | Zero signing-key access, EIP-712 verification, low-`s` enforcement, DNS-level SSRF defense, redirect blocking, Slowloris/body limits |
| Isolated Settlement Worker | `services/settler/` | `AwsKmsSigner` SigV4 & EIP-2 low-`s` normalization, fail-closed prod signer guard, gas/beta-cap enforcement, secret redaction |
| Atomic Wallet Firewall | `services/proxy/src/lua/` | Atomicity of kill-switch, nonce anti-replay, sliding-window RPM/loop breaker, exact integer daily cap, idempotent rollback |
| Control Plane & Dashboard | `apps/dashboard/` | Session auth (`scrypt`), CSRF origin checks, anti-IDOR tenant isolation, RBAC least-privilege DB role, instant kill-switch sync |
| Client SDKs | `packages/sdk-python/`, `packages/sdk-ts/` | Pre-signing `LocalWalletFirewall` checks, canonical `compute_nonce` / EIP-712 signing, strict integer/BigInt money handling |

Out of scope: denial-of-service against third-party RPC/hosting providers, social engineering, and vulnerabilities requiring physical access to an operator's KMS/HSM.

## Core Security Invariants & Audit Artifacts

Pay402 enforces seven non-negotiable invariants documented in [`AGENTS.md`](AGENTS.md):

1. **Zero floating-point for money:** `MicroUsdc(u64)` (Rust), `BIGINT` (PostgreSQL), `uint256` (Solidity), strict `int`/`bigint` (SDKs), denominated in micro-USDC (`1 USDC = 1_000_000`).
2. **Strict process isolation:** `services/proxy` and `apps/dashboard` never read, store, or access `RELAYER_PRIVATE_KEY` or KMS signing keys; only `services/settler` signs transactions.
3. **EIP-3009 only:** `PaymentSplitter` accepts only `receiveWithAuthorization` and holds zero USDC balance at rest.
4. **Atomic firewall enforcement:** kill-switch, nonce anti-replay, loop breaker, RPM limit, and daily spend reservation execute inside single Redis Lua scripts.
5. **SSRF defense:** outbound proxy connections validate resolved IPs at connect time, block loopback/private/link-local/metadata/IPv6-mapped ranges and obfuscated IPv4 literals, and disable HTTP redirects.
6. **Header & secret hygiene:** raw `X-PAYMENT`, `X-AGENT-POLICY-KEY`, private keys, and credentials are stripped before forwarding upstream and redacted from logs and debug output.
7. **Append-only audit trail:** `payment_ledger`, `settlement_events`, and `audit_events` are restricted to append-only `INSERT` for application DB roles.

### Related Documentation

- Threat Model: [`docs/security/threat-model.md`](docs/security/threat-model.md)
- Smart Contract Slither Audit: [`docs/security/slither-report-phase1.md`](docs/security/slither-report-phase1.md)
- Phase 5 Hardening & Adversarial Report: [`docs/security/phase5-hardening-report.md`](docs/security/phase5-hardening-report.md)
- Incident Response Runbook: [`docs/security/incident-runbook.md`](docs/security/incident-runbook.md)
- Mainnet Launch Checklist: [`docs/security/mainnet-launch-checklist.md`](docs/security/mainnet-launch-checklist.md)

