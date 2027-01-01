# Pay402 Production Incident Runbook

**Scope:** Base Mainnet (`chainId: 8453`) Capped Beta — `pay402-proxy`, `pay402-settler`, `pay402-dashboard`, `PaymentSplitter`, Redis, PostgreSQL.

**Golden Rules:**
1. **Fail Closed First, Investigate Second.** Stop financial blast radius before digging into logs.
2. **Never log, paste, or share secrets** (`AWS_SECRET_ACCESS_KEY`, `X-AGENT-POLICY-KEY`, raw `X-PAYMENT`, webhook URLs, or database passwords).
3. **Never delete or mutate `payment_ledger`, `settlement_events`, or `audit_events`.** Append-only audit integrity is mandatory.

---

## 1. Global Emergency Pause (< 1 ms, Zero Restart)

**Trigger:** Suspected exploit, abnormal drain rate, upstream compromise, or `splitter_nonzero_usdc` / `beta_daily_cap_100` CRITICAL alert.

### Pause Immediately
```bash
docker exec -it pay402-prod-redis redis-cli -a "$REDIS_PASSWORD" SET fw:global:paused "1"
```
**Expected Effect:** Every paid `/p/*` and `/mcp/*` request immediately returns `503 SERVICE_UNAVAILABLE` (`errorCode: "GATEWAY_PAUSED"`, `reason: "GATEWAY_PAUSED"`) without restarting any container.

### Verify Pause Is Active
```bash
curl -sS -o /dev/null -w "%{http_code}\n" -X POST https://<DOMAIN>/p/<active-slug>
# Expected: 503
```

### Resume After Root Cause Is Resolved
```bash
docker exec -it pay402-prod-redis redis-cli -a "$REDIS_PASSWORD" DEL fw:global:paused
```

---

## 2. Pause `PaymentSplitter` On-Chain via Safe Multisig

**Trigger:** Confirmed relayer compromise, smart contract anomaly, or suspected unauthorized on-chain settlement attempts.

1. Open the **Owner Safe Multisig** (`OWNER_ADDRESS`) on Base Mainnet (`chainId: 8453`).
2. Create a new Transaction Builder call to `PaymentSplitter` (`SPLITTER_CONTRACT_ADDRESS`):
   - **Function:** `pause()` (no arguments)
3. Verify the simulated transaction succeeds (`paused()` flips from `false` to `true`).
4. Collect threshold signer approvals (e.g., 2-of-3 / 3-of-5) and execute.
5. Verify on-chain:
   ```bash
   cast call "$SPLITTER_CONTRACT_ADDRESS" "paused()(bool)" --rpc-url "$BASE_MAINNET_RPC_URL"
   # Expected: true
   ```
6. Note: Even while paused, `PaymentSplitter` retains zero USDC at rest. Do **not** call `unpause()` until the root cause is closed and verified on staging.

---

## 3. Compromised Relayer Key Rotation (AWS KMS)

**Trigger:** Suspected AWS credential leak, unauthorized KMS `Sign` calls in CloudTrail, or unexpected relayer transactions.

1. **Immediate Containment:**
   - Execute Section 1 (Global Emergency Pause) and Section 2 (On-chain `pause()`).
   - Stop the settler container:
     ```bash
     docker compose -f infra/docker-compose.prod.yml stop settler
     ```
2. **Revoke Old Relayer On-Chain (Owner Safe Multisig):**
   - Call `setRelayer(OLD_RELAYER_ADDRESS, false)` on `PaymentSplitter`.
   - Disable the compromised AWS KMS key (`aws kms disable-key --key-id "$OLD_KMS_KEY_ID"`) and revoke the IAM access keys / session tokens.
3. **Provision Replacement Relayer:**
   - Create a new asymmetric `ECC_SECG_P256K1` (`SIGN_VERIFY`) KMS key (`NEW_KMS_KEY_ID`) with least-privilege IAM policy allowing `kms:GetPublicKey` and `kms:Sign` only to the settler role.
   - Derive the new EVM address (`NEW_RELAYER_ADDRESS`) from its SPKI public key.
   - Fund `NEW_RELAYER_ADDRESS` with minimal Base ETH gas (e.g., 0.05–0.1 ETH).
4. **Authorize & Redeploy:**
   - Call `setRelayer(NEW_RELAYER_ADDRESS, true)` via the **Owner Safe Multisig**.
   - Update `AWS_KMS_KEY_ID` (and IAM credentials) in the secret manager / host `.env`, **never** in Git.
   - Restart `settler` and verify `/healthz` + `pay402_settler_tx_total` metrics.
   - Verify old relayer is revoked:
     ```bash
     cast call "$SPLITTER_CONTRACT_ADDRESS" "authorizedRelayers(address)(bool)" "$OLD_RELAYER_ADDRESS" --rpc-url "$BASE_MAINNET_RPC_URL"
     # Expected: false
     ```
5. Unpause on-chain via Safe Multisig, then `DEL fw:global:paused`.

---

## 4. Freeze or Rotate a Compromised Agent Policy

**Trigger:** Suspicious loop/spend pattern from a single agent wallet or leaked `X-AGENT-POLICY-KEY`.

### Via Control Plane UI / API (Preferred)
1. Log into Dashboard -> **Firewall** -> click **Freeze** on the affected policy (atomically updates PostgreSQL `is_frozen=true` and Redis `fw:frozen:{policy_id}="1"`).
2. Click **Rotate Key** to invalidate the compromised key immediately; distribute the one-time `agp_live_...` key securely to the agent operator.

### Emergency CLI Freeze (if Dashboard is unreachable)
```bash
docker exec -it pay402-prod-redis redis-cli -a "$REDIS_PASSWORD" SET "fw:frozen:${POLICY_ID}" "1"
```
Follow up by updating `agent_policies.is_frozen = TRUE` and inserting an `audit_events` record once DB admin access is restored.

---

## 5. Dead-Letter Queue (`stream:settlements:dlq`) Inspection & Reconciliation

**Trigger:** `settlement_dlq_nonempty` CRITICAL alert from `infra/monitor/watchdog.py`.

1. **Inspect DLQ Entries (Read-Only):**
   ```bash
   docker exec -it pay402-prod-redis redis-cli -a "$REDIS_PASSWORD" XLEN stream:settlements:dlq
   docker exec -it pay402-prod-redis redis-cli -a "$REDIS_PASSWORD" XRANGE stream:settlements:dlq - + COUNT 20
   ```
2. **Cross-Check Ledger & Chain State:**
   ```sql
   SELECT id, request_id, latest_status, amount_micro_usdc, tx_hash, error_code, error_message
   FROM v_payment_ledger_latest
   WHERE latest_status IN ('manual_review', 'settle_failed_retrying')
   ORDER BY created_at DESC
   LIMIT 50;
   ```
   - Check `USDC.authorizationState(payer, nonce)` on Base Mainnet to verify whether the EIP-3009 authorization was already consumed on-chain.
   - Check `eth_getBalance(relayer)` and current Base gas price vs `MAX_GAS_PRICE_GWEI`.
3. **Resolution Paths:**
   - **Already settled on-chain:** Append a reconciling `settled` note/incident ticket (do not overwrite historical rows) and remove the processed DLQ entry with `XDEL stream:settlements:dlq <id>`.
   - **Transient gas / low ETH failure & auth still unused + unexpired:** Top up relayer ETH (or adjust `MAX_GAS_PRICE_GWEI`), re-enqueue the exact JSON payload to `stream:settlements` via `XADD` only after verifying `validBefore > now`, and delete the old DLQ entry with `XDEL`.
   - **Permanent failure (`CONTRACT_REVERT`, `SETTLER_BETA_CAP_EXCEEDED`, expired auth):** Leave `manual_review` intact in `settlement_events` for finance reconciliation, notify the API provider, archive the DLQ payload offline (with secrets redacted), and clear the resolved entry with `XDEL`.

---

## 6. Accidental USDC Sweep (Non-Zero `PaymentSplitter` Balance)

**Trigger:** `splitter_nonzero_usdc` CRITICAL alert.

1. Confirm whether the funds were sent directly via standard ERC-20 `transfer` (not `settle`).
2. Pause gateway if unexpected inflow persists (`SET fw:global:paused "1"`).
3. From the **Owner Safe Multisig**, call `sweepAccidentalTokens(BASE_MAINNET_USDC, TREASURY_SAFE_ADDRESS)`.
4. Confirm `USDC.balanceOf(SPLITTER_CONTRACT_ADDRESS) == 0`.

