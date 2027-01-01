# Base Mainnet (`chainId: 8453`) Capped Beta Launch Checklist (Go / No-Go)

Complete **every** checkbox before broadcasting `DeployBaseMainnet.s.sol` or routing real USDC traffic.

---

## 1. Smart Contract & Multisig Safe Readiness

- [ ] **Owner Multisig Safe** deployed on Base Mainnet (`chainId: 8453`), threshold >= 2-of-3 hardware wallets, verified on Basescan.
- [ ] **Treasury Multisig Safe** deployed on Base Mainnet (`chainId: 8453`), distinct from hot relayer address.
- [ ] **Official Circle USDC** address confirmed: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (`name = "USD Coin"`, `version = "2"`).
- [ ] `make contracts-build && make contracts-test && make contracts-slither` green (**0 High, 0 Medium** Slither, `DeployBaseMainnet.t.sol` passing).
- [ ] Dry-run simulation executed first (NO `--broadcast`):
  ```bash
  forge script script/DeployBaseMainnet.s.sol:DeployBaseMainnet \
    --rpc-url "$BASE_MAINNET_RPC_URL"
  ```
- [ ] Post-broadcast verification on Basescan: verify `PaymentSplitter` source, confirm `USDC()`, `treasury()`, `owner()`, `authorizedRelayers(relayer)`, `MAX_FEE_BPS() == 500`, and `USDC.balanceOf(PaymentSplitter) == 0`.

## 2. AWS KMS & Relayer Security

- [ ] Asymmetric KMS key created: `KeySpec=ECC_SECG_P256K1`, `KeyUsage=SIGN_VERIFY` (export of private key mathematically impossible).
- [ ] Dedicated IAM role/user scoped strictly to `kms:GetPublicKey` and `kms:Sign` on that single KMS key ARN; AWS CloudTrail auditing enabled.
- [ ] Relayer EVM address derived from KMS SPKI public key matches `RELAYER_ADDRESS` passed to `DeployBaseMainnet.s.sol`.
- [ ] Relayer funded with minimal gas only (recommended: `0.05–0.10 ETH` on Base Mainnet).
- [ ] `PAY402_ENV=production` and `SETTLER_SIGNER_MODE=aws_kms` set; **zero** `RELAYER_PRIVATE_KEY` present in any host `.env`, Docker Compose, proxy, or dashboard container.

## 3. Capped Beta Guardrails & Proxy Hardening

- [ ] `PAY402_BETA_MAX_PER_TX_MICRO_USDC=10000000` ($10.00/tx initial cap) configured on `proxy`.
- [ ] `SETTLER_BETA_MAX_PER_TX_MICRO_USDC=10000000` ($10.00/tx double-check) configured on `settler`.
- [ ] `PAY402_BETA_GLOBAL_DAILY_CAP_MICRO_USDC=500000000` ($500.00/day global cap) configured on `proxy`.
- [ ] `PAY402_ALLOW_LOCAL_UPSTREAM=false` on both `proxy` and `dashboard`.
- [ ] `PAY402_REQUIRE_AGENT_POLICY=true` on `proxy`.
- [ ] `PAY402_COOKIE_SECURE=true` on `dashboard`.
- [ ] Dedicated strong PostgreSQL and Redis passwords generated and stored outside Git; least-privilege roles (`pay402_proxy`, `pay402_settler`, `pay402_dashboard`) applied via `infra/migrations/0001..0004`.

## 4. Infrastructure, TLS & Container Hardening

- [ ] All 3 production images built via hardened multi-stage non-root Dockerfiles (`UID 65532`), verified zero `/bin/sh` in Rust distroless images, and scanned clean with Trivy (`CRITICAL,HIGH`).
- [ ] `infra/docker-compose.prod.yml` deployed with 3 isolated networks (`dmz_net`, `internal_data_net` internal-only, `relayer_egress_net`), `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, CPU/RAM limits.
- [ ] Caddy/TLS reverse proxy configured (`infra/caddy/Caddyfile.example`), valid HTTPS certificate issued, HSTS enabled, and `/metrics*` returns `403` from the public internet.
- [ ] Firewall / security groups allow inbound `80/443` only (PostgreSQL `5432`, Redis `6379`, metrics `9101`/`9102` NOT exposed publicly).

## 5. Observability, Alerting & Runbook Drill

- [ ] Internal Prometheus scraper polling `proxy:9101/metrics` and `settler:9102/metrics`.
- [ ] `infra/monitor/watchdog.py` running every 30–60s with live Telegram/Discord/PagerDuty webhook configured (`ALERT_COOLDOWN_SECS=300`).
- [ ] Test alert delivered to on-call channel and verified zero secret/URL leakage in logs.
- [ ] On-call engineer reviewed and rehearsed `docs/security/incident-runbook.md` (Global Pause `fw:global:paused=1`, Safe `pause()`, KMS key rotation, DLQ reconciliation).

## 6. Post-Launch Canary Verification (First 24 Hours)

- [ ] Execute 1 live micro-payment (`100_000` micro-USDC = `$0.10`) through the public TLS endpoint using an allowlisted beta agent key.
- [ ] Confirm on Basescan: `payer -$0.10`, `provider +$0.0985`, `treasury Safe +$0.0015`, `PaymentSplitter == $0.00`.
- [ ] Confirm `pay402_settler_tx_total{outcome="settled"}` increments by `1`, DLQ length stays `0`, and `watchdog.py` reports 0 alerts.
- [ ] Keep Capped Beta limits active for at least 7 days before considering any cap increase.

## Sign-Off

| Role | Name / Handle | Decision (`GO` / `NO-GO`) | Date (UTC) |
| --- | --- | --- | --- |
| Project Owner / Security Lead | | | |
| Multisig Signer #1 | | | |
| Multisig Signer #2 | | | |

