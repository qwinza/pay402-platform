# PRD-01: Stateless EIP-3009 PaymentSplitter Smart Contract & Security Audit Gate

- **Phase:** Fase 1 — Smart Contract & On-Chain Settlement Foundation
- **Status:** Ready for Implementation
- **Target Stack:** Solidity `0.8.24` (locked pragma), Foundry (`forge`, `cast`), OpenZeppelin Contracts v5, Slither Static Analyzer
- **Target Networks:** Local Anvil (`chainId: 84532`), Base Sepolia Testnet (`chainId: 84532`)
- **Depends On:** `AGENTS.md`, `PRD-00-INFRASTRUCTURE-FOUNDATION.md`

---

## 1. Objective

Membangun dan memverifikasi smart contract `PaymentSplitter.sol` yang bersifat **stateless (zero USDC balance at rest)**, kompatibel penuh dengan USDC **EIP-3009 (`receiveWithAuthorization`)**, tahan terhadap *rogue relayer tampering*, *mempool front-running*, dan *reentrancy*, serta lulus unit test, fuzz test, invariant test, dan analisis statis Slither sebelum diintegrasikan dengan `services/proxy` dan `services/settler` pada Fase 2.

---

## 2. Scope Boundaries

### In-Scope (WAJIB Dikerjakan)

1. Inisialisasi Foundry project di dalam folder `contracts/` (menggantikan `.gitkeep`) dengan OpenZeppelin Contracts v5 (`ReentrancyGuard`, `Pausable`, `Ownable2Step`, `SafeERC20`, `IERC20`).
2. Pembuatan interface `contracts/src/interfaces/IEIP3009.sol` yang sesuai standar Circle USDC FiatTokenV2 (`receiveWithAuthorization` dan `authorizationState`).
3. Implementasi `contracts/src/PaymentSplitter.sol` lengkap dengan:
   - Deterministic Bound Nonce (`computeNonce`) yang mengikat `(chainId, splitterAddress, provider, feeBps, requestHash, salt)`.
   - Split atomik bebas *dust*: `fee = (amount * feeBps) / 10_000`, `providerAmount = amount - fee`.
   - `MAX_FEE_BPS = 500` (5% hard cap konstan, selaras dengan `crates/pay402-core`).
   - Proteksi `onlyRelayer`, `whenNotPaused`, `nonReentrant`, `Ownable2Step`, penolakan ETH native (`receive`/`fallback`), dan fungsi darurat `sweepAccidentalTokens`.
4. Pembuatan `contracts/test/mocks/MockUSDC.sol` yang mengimplementasikan EIP-712 + EIP-3009 secara akurat (6 desimal, validasi `msg.sender == to`, rentang waktu `validAfter`/`validBefore`, keunikan nonce, dan `ECDSA.recover` anti-malleability).
5. Suite pengujian lengkap di Foundry:
   - `contracts/test/PaymentSplitter.t.sol` (unit test + security attack test + fuzz test).
   - `contracts/test/PaymentSplitter.invariant.t.sol` (stateful invariant test via Handler).
6. Skrip deployment Foundry:
   - `contracts/script/DeployLocalAnvil.s.sol` (deploy `MockUSDC` + `PaymentSplitter` ke Anvil lokal `127.0.0.1:8545` untuk kebutuhan integrasi Fase 2).
   - `contracts/script/DeployBaseSepolia.s.sol` (deploy `PaymentSplitter` ke Base Sepolia menggunakan alamat USDC resmi `0x036CbD53842c5426634e7929541eC2318f3dCF7e`).
7. Pembaruan `docs/protocol/pay402-v1.md` untuk mendokumentasikan formula kanonis `computeNonce` sehingga implementasi Rust di Fase 2 cocok 100% bit-for-bit.
8. Penambahan target `Makefile` (`contracts-build`, `contracts-test`, `contracts-slither`, `contracts-deploy-local`) dan pembaruan `docs/prd/STATUS.md`.

### Out-of-Scope (JANGAN Dikerjakan di Fase Ini)

- Implementasi HTTP reverse proxy, SSRF guard, atau Redis Lua firewall di Rust (Fase 2 & Fase 3).
- Pembuatan `services/settler` transaction manager penuh (Fase 2).
- Deploy ke Base Mainnet (Fase 6).
- Perubahan pada database migration `0001_init.sql` (kecuali jika ada inkonsistensi kritis yang dilaporkan terlebih dahulu).

---

## 3. Directory Structure Specification (`contracts/`)

```text
contracts/
├── foundry.toml
├── remappings.txt
├── lib/
│   ├── forge-std/
│   └── openzeppelin-contracts/
├── src/
│   ├── interfaces/
│   │   └── IEIP3009.sol
│   └── PaymentSplitter.sol
├── test/
│   ├── mocks/
│   │   └── MockUSDC.sol
│   ├── PaymentSplitter.t.sol
│   └── PaymentSplitter.invariant.t.sol
└── script/
    ├── DeployLocalAnvil.s.sol
    └── DeployBaseSepolia.s.sol
```

---

## 4. Technical & Security Requirements

### 4.1 Compiler & Foundry Configuration (`contracts/foundry.toml`)

- Locked pragma: `pragma solidity 0.8.24;` di seluruh file `src/`.
- `optimizer = true`, `optimizer_runs = 200`, `evm_version = "cancun"` (atau `"shanghai"` yang kompatibel penuh dengan Base Sepolia).
- Konfigurasi fuzz & invariant minimal:
  - `[fuzz] runs = 1000`
  - `[invariant] runs = 256`, `depth = 32`, `fail_on_revert = false`

### 4.2 Spesifikasi `PaymentSplitter.sol`

#### Constants & Immutables
- `IEIP3009 public immutable USDC;`
- `uint16 public constant MAX_FEE_BPS = 500;` (5.00% maks, identik dengan `crates/pay402-core/src/money.rs`)
- `uint16 public constant BPS_DENOMINATOR = 10_000;`

#### State Variables
- `address public treasury;` (di produksi menunjuk ke Multisig Safe; bukan hot wallet relayer)
- `mapping(address => bool) public authorizedRelayers;`

#### Custom Errors (Hemat Gas & Eksplisit)
- `ZeroAddress()`
- `ZeroAmount()`
- `FeeBpsExceedsMax(uint16 provided, uint16 maxAllowed)`
- `InvalidProvider(address provider)` (menolak `address(0)` dan `address(this)`)
- `UnauthorizedRelayer(address caller)`
- `NativeEthNotAccepted()`

#### Events
- `event PaymentSettled(bytes32 indexed nonce, bytes32 indexed requestHash, address indexed payer, address provider, uint256 amount, uint256 providerAmount, uint256 feeAmount, uint16 feeBps);`
- `event TreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);`
- `event RelayerStatusUpdated(address indexed relayer, bool authorized);`
- `event TokensSwept(address indexed token, address indexed to, uint256 amount);`

#### Core Functions
1. `constructor(address usdc_, address treasury_, address initialOwner_, address initialRelayer_)`
   - Validasi semua alamat non-zero (jika salah satu `address(0)`, revert `ZeroAddress()`).
   - Set `USDC = IEIP3009(usdc_)`, `treasury = treasury_`, `authorizedRelayers[initialRelayer_] = true`, dan inisialisasi `Ownable(initialOwner_)`.
2. `computeNonce(address provider, uint16 feeBps, bytes32 requestHash, bytes32 salt) public view returns (bytes32)`
   - Formula kanonis:
     ```solidity
     keccak256(abi.encode(block.chainid, address(this), provider, feeBps, requestHash, salt))
     ```
3. `settle(address from, address provider, uint256 amount, uint16 feeBps, uint256 validAfter, uint256 validBefore, bytes32 requestHash, bytes32 salt, uint8 v, bytes32 r, bytes32 s) external whenNotPaused nonReentrant onlyRelayer`
   - Validasi input (Checks):
     - `from != address(0)` -> else `ZeroAddress()`
     - `provider != address(0) && provider != address(this)` -> else `InvalidProvider(provider)`
     - `amount > 0` -> else `ZeroAmount()`
     - `feeBps <= MAX_FEE_BPS` -> else `FeeBpsExceedsMax(feeBps, MAX_FEE_BPS)`
   - Hitung `bytes32 nonce = computeNonce(provider, feeBps, requestHash, salt);`
   - Hitung pembagian dana:
     - `uint256 feeAmount = (amount * uint256(feeBps)) / uint256(BPS_DENOMINATOR);`
     - `uint256 providerAmount = amount - feeAmount;`
   - Eksekusi interaksi (Interactions):
     - Panggil `USDC.receiveWithAuthorization(from, address(this), amount, validAfter, validBefore, nonce, v, r, s);`
     - Transfer `providerAmount` ke `provider` menggunakan `SafeERC20.safeTransfer` (jika `providerAmount > 0`).
     - Transfer `feeAmount` ke `treasury` menggunakan `SafeERC20.safeTransfer` (jika `feeAmount > 0`).
   - Emit `PaymentSettled(...)`.
4. Admin Controls (`onlyOwner`):
   - `setTreasury(address newTreasury)` (tolak `address(0)` dan `address(this)`).
   - `setRelayer(address relayer, bool authorized)` (tolak `address(0)`).
   - `pause()` dan `unpause()`.
   - `sweepAccidentalTokens(IERC20 token, address to)` (tolak `address(0)`; hanya untuk menyelamatkan token yang tak sengaja dikirim langsung ke alamat kontrak).
5. Native ETH Rejection:
   - `receive() external payable { revert NativeEthNotAccepted(); }`
   - `fallback() external payable { revert NativeEthNotAccepted(); }`

### 4.3 Security & Testing Requirements

#### Unit & Attack Simulation Tests (`PaymentSplitter.t.sol`)
Wajib mencakup seluruh skenario berikut:
1. **Happy Path & Fee Math:** `feeBps = 0`, `feeBps = 150` (1.5%), `feeBps = 500` (5%), dan `amount = 1` mikro-USDC (`fee = 0`, `provider = 1`, nol dust loss).
2. **Access Control & Lifecycle:** `Ownable2Step` (pending owner harus memanggil `acceptOwnership()`), `setRelayer`, `setTreasury`, `pause()`/`unpause()`, serta `sweepAccidentalTokens`.
3. **Attack — Unauthorized Relayer / Front-Running:** Alamat non-relayer memanggil `settle()` -> revert `UnauthorizedRelayer`. Penyerang memanggil `MockUSDC.receiveWithAuthorization()` langsung dengan `to = address(splitter)` -> revert karena `msg.sender != to`.
4. **Attack — Rogue Relayer Redirection:** Relayer yang sah mencoba mengganti `provider` atau menaikkan `feeBps` menggunakan tanda tangan valid milik payer -> `computeNonce` menghasilkan hash berbeda -> revert di `MockUSDC.receiveWithAuthorization`.
5. **Attack — Replay & Expiry:** Penggunaan ulang `(requestHash, salt)` yang sama -> revert; `block.timestamp <= validAfter` -> revert; `block.timestamp >= validBefore` -> revert.
6. **Attack — Validation & Native ETH:** `feeBps = 501` -> revert `FeeBpsExceedsMax`; `amount = 0` -> revert `ZeroAmount`; kirim ETH ke kontrak -> revert `NativeEthNotAccepted`.

#### Fuzz & Invariant Tests
- **`testFuzz_SettleConservation(uint96 amount, uint16 feeBps, bytes32 requestHash, bytes32 salt)`**:
  - `bound(amount, 1, 1e15)` dan `bound(feeBps, 0, 500)`.
  - Pastikan selalu berlaku: `providerDelta + treasuryDelta == amount`, `usdc.balanceOf(address(splitter)) == 0`, dan `feeAmount <= (amount * 500) / 10_000`.
- **`PaymentSplitter.invariant.t.sol`**:
  - `invariant_ZeroUsdcBalanceAtRest`: Setelah rangkaian pemanggilan acak `settle`, `pause`/`unpause`, dan pembaruan treasury, `usdc.balanceOf(address(splitter)) == 0`.
  - `invariant_TotalValueConserved`: `handler.ghostTotalSettled() == handler.ghostTotalProviderReceived() + handler.ghostTotalTreasuryReceived()`.

### 4.4 Static Analysis Gate (Slither)

- Jalankan Slither terhadap `contracts/src/PaymentSplitter.sol` (dengan filter mengecualikan direktori `lib/` dan `test/`).
- **Zero High & Zero Medium findings** wajib terpenuhi. Jika ada temuan Informational/Low yang merupakan *false positive* wajar (mis. versi Solidity atau pola assembly OpenZeppelin), dokumentasikan justifikasinya secara singkat di `docs/security/slither-report-phase1.md`.

### 4.5 Local Anvil Smoke Deployment

- `make contracts-deploy-local` harus berhasil men-deploy `MockUSDC` dan `PaymentSplitter` ke container `pay402-anvil` (`http://127.0.0.1:8545`, `chain-id 84532`) dan memverifikasi hasil deploy dengan `cast call` (membaca `MAX_FEE_BPS()`, `treasury()`, dan `USDC()`).

---

## 5. Acceptance Criteria (Definition of Done)

Fase 1 dinyatakan **SELESAI** hanya jika seluruh verifikasi berikut lulus di terminal lokal:

1. `forge build` (atau via container Foundry jika `forge` belum ada di host) lulus tanpa error dan tanpa warning compiler.
2. `forge test -vvv` lulus 100% seluruh unit test, security attack test, fuzz test (1.000 runs), dan invariant test (256 runs x depth 32).
3. Slither selesai dijalankan terhadap `contracts/src/PaymentSplitter.sol` dengan **0 temuan High dan 0 temuan Medium**, serta laporan ringkas disimpan di `docs/security/slither-report-phase1.md`.
4. `make contracts-deploy-local` berhasil men-deploy `MockUSDC` dan `PaymentSplitter` ke `pay402-anvil` (`127.0.0.1:8545`) dan terverifikasi via `cast call`.
5. `docs/protocol/pay402-v1.md` telah diperbarui dengan spesifikasi kanonis `computeNonce`.
6. Regresi Fase 0 tetap hijau: `make check` dan `make test` lulus 100%.
7. `docs/prd/STATUS.md` diperbarui dengan ringkasan Fase 1, jumlah tes Foundry, hasil Slither, dan alamat deploy lokal Anvil.