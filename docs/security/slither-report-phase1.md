# Slither Static Analysis Report — Fase 1 (`PaymentSplitter.sol`)

- **Date:** 2026-12-31
- **Target Contract:** [`contracts/src/PaymentSplitter.sol`](file:///Users/macbookpro/peje/project/pay402-platform/contracts/src/PaymentSplitter.sol) (and [`contracts/src/interfaces/IEIP3009.sol`](file:///Users/macbookpro/peje/project/pay402-platform/contracts/src/interfaces/IEIP3009.sol))
- **Compiler:** Solidity `0.8.24` (`optimizer = true`, `optimizer_runs = 200`, `evm_version = "cancun"`, `via_ir = false`)
- **Analyzer:** `slither-analyzer 0.11.6` (`solc-select 1.2.0`, 102 detectors)
- **Foundry Toolchain:** `ghcr.io/foundry-rs/foundry:latest` (`forge 1.11.0`, via ephemeral Docker shim in `Makefile` to avoid collision with host Laravel Forge CLI)
- **Gate Result:** **PASSED — 0 High, 0 Medium, 0 Low, 1 Informational**

---

## 1. Command Executed

```bash
make contracts-slither
```

Underlying command executed inside `contracts/` (with `--filter-paths` excluding `lib/`, `test/`, and `script/`):

```bash
slither . \
  --filter-paths "lib/|test/|script/" \
  --exclude-dependencies \
  --fail-medium
```

Exit code: `0` (`11 contracts with 102 detectors, 1 result(s) found`).

---

## 2. Severity Summary

| Severity | Active Findings | Suppressed False Positives | Status |
| --- | ---: | ---: | --- |
| **High** | **0** | 0 | PASS |
| **Medium** | **0** | 2 (documented below) | PASS |
| **Low** | **0** | 0 | PASS |
| **Informational** | **1** | 0 | Accepted (PRD-01 spec) |
| **Optimization** | **0** | 0 | PASS |

---

## 3. Itemized Findings & Justifications

### 3.1 Active Findings

1. **`naming-convention` (Informational, High Confidence)**
   - **Location:** `src/PaymentSplitter.sol#22` — `IEIP3009 public immutable USDC;`
   - **Justification:** Accepted by design. PRD-01 §4.2 explicitly specifies the immutable public getter name `USDC` (all caps matching the token ticker) and Gate 4 verifies `USDC()` on-chain via `cast call`. Renaming it would break the PRD-01 ABI contract.

### 3.2 Suppressed False Positives (Inline Justifications)

Two initial Medium-severity detector hits on `src/PaymentSplitter.sol` were reviewed, verified as non-vulnerabilities / false positives, and annotated inline with `slither-disable-next-line` directives so `--fail-medium` remains enforceable in CI without silencing real issues:

1. **`locked-ether` (Medium, High Confidence — False Positive)**
   - **Location:** `src/PaymentSplitter.sol#18` (`contract PaymentSplitter`)
   - **Trigger:** `receive() external payable` and `fallback() external payable` exist without an ETH withdrawal function.
   - **Justification:** Both functions unconditionally execute `revert NativeEthNotAccepted();` (per PRD-01 §4.2 §5). The contract cannot accept or lock native ETH via normal transfers or unknown calldata. Verified by `test_Attack_InputValidationAndNativeEthRejection`.

2. **`incorrect-equality` (Medium, High Confidence — Safe Guard)**
   - **Location:** `src/PaymentSplitter.sol#197` (`if (balance == 0)` inside `sweepAccidentalTokens`)
   - **Trigger:** Strict equality check on `token.balanceOf(address(this))`.
   - **Justification:** The check only prevents wasting gas and emitting a zero-value `TokensSwept` event when nothing is held by the contract. Unlike a balance-equality invariant, an attacker sending 1 wei of dust cannot cause a denial-of-service — `balance` becomes non-zero and `sweepAccidentalTokens` sweeps the full balance (including the dust).

---

## 4. Additional Static Check Notes (Foundry `forge lint` v1.11.0)

`forge build --sizes` completed with **0 errors and 0 Solc 0.8.24 compiler warnings**. During this phase, `nonReentrant` was moved to the first modifier position on both `settle()` and `sweepAccidentalTokens()`, clearing both `non-reentrant-not-first` lint warnings. The remaining three `forge lint` notices are verified non-issues:

- `missing-events-access-control` (`src/PaymentSplitter.sol:174`): False positive — `RelayerStatusUpdated(relayer, authorized)` is emitted on line 176 in the same function.
- `reentrancy-no-eth` (`src/PaymentSplitter.sol:127`): False positive — `settle` is protected by OpenZeppelin v5 `ReentrancyGuard` (`nonReentrant` placed first).
- `reentrancy-events` (`src/PaymentSplitter.sol:150`): Accepted — `PaymentSettled` is emitted after `USDC.receiveWithAuthorization` and `SafeERC20.safeTransfer` so the event is only logged upon full settlement success; `nonReentrant` prevents reentrancy reordering.

---

## 5. Gate Confirmation

Per **PRD-01 §4.4 (Static Analysis Gate)**, `contracts/src/PaymentSplitter.sol` achieves **0 High and 0 Medium active findings** under Slither `0.11.6` with `--fail-medium`. The Static Analysis Gate is **PASSED**.

