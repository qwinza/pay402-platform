// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IEIP3009} from "./interfaces/IEIP3009.sol";

/// @title PaymentSplitter
/// @notice Stateless EIP-3009 payment splitter for Pay402 Gateway settlements.
/// @dev Enforces zero USDC balance at rest, hard-capped platform fees, and bound nonces
///      so even a compromised relayer cannot redirect funds or alter fee rates.
// slither-disable-next-line locked-ether -- receive() and fallback() unconditionally revert NativeEthNotAccepted().
contract PaymentSplitter is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice USDC token contract supporting EIP-3009 `receiveWithAuthorization`.
    IEIP3009 public immutable USDC;

    /// @notice Maximum allowed platform fee in basis points (5.00%).
    uint16 public constant MAX_FEE_BPS = 500;

    /// @notice Basis-points denominator (100.00%).
    uint16 public constant BPS_DENOMINATOR = 10_000;

    /// @notice Platform treasury recipient (Multisig Safe in production).
    address public treasury;

    /// @notice Authorized settler relayers permitted to invoke `settle`.
    mapping(address => bool) public authorizedRelayers;

    error ZeroAddress();
    error ZeroAmount();
    error FeeBpsExceedsMax(uint16 provided, uint16 maxAllowed);
    error InvalidProvider(address provider);
    error InvalidTreasury(address invalidTreasury);
    error UnauthorizedRelayer(address caller);
    error NativeEthNotAccepted();

    event PaymentSettled(
        bytes32 indexed nonce,
        bytes32 indexed requestHash,
        address indexed payer,
        address provider,
        uint256 amount,
        uint256 providerAmount,
        uint256 feeAmount,
        uint16 feeBps
    );

    event TreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);
    event RelayerStatusUpdated(address indexed relayer, bool authorized);
    event TokensSwept(address indexed token, address indexed to, uint256 amount);

    modifier onlyRelayer() {
        if (!authorizedRelayers[msg.sender]) {
            revert UnauthorizedRelayer(msg.sender);
        }
        _;
    }

    /// @param usdc_ Address of the EIP-3009 USDC token contract.
    /// @param treasury_ Initial platform treasury address.
    /// @param initialOwner_ Initial contract owner (two-step transferable).
    /// @param initialRelayer_ Initial authorized relayer address.
    constructor(address usdc_, address treasury_, address initialOwner_, address initialRelayer_)
        Ownable(_requireNonZero(initialOwner_))
    {
        if (usdc_ == address(0) || treasury_ == address(0) || initialRelayer_ == address(0)) {
            revert ZeroAddress();
        }
        if (treasury_ == address(this)) {
            revert InvalidTreasury(treasury_);
        }

        USDC = IEIP3009(usdc_);
        treasury = treasury_;
        authorizedRelayers[initialRelayer_] = true;

        emit TreasuryUpdated(address(0), treasury_);
        emit RelayerStatusUpdated(initialRelayer_, true);
    }

    /// @notice Computes the canonical EIP-3009 nonce bound to chain, splitter, provider, fee, request, and salt.
    /// @dev Prevents a compromised relayer from changing `provider` or `feeBps` with a valid payer signature.
    function computeNonce(address provider, uint16 feeBps, bytes32 requestHash, bytes32 salt)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(block.chainid, address(this), provider, feeBps, requestHash, salt));
    }

    /// @notice Atomically pulls USDC via EIP-3009 `receiveWithAuthorization` and splits it between provider and treasury.
    /// @dev Leaves zero USDC balance at rest in this contract.
    function settle(
        address from,
        address provider,
        uint256 amount,
        uint16 feeBps,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 requestHash,
        bytes32 salt,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant whenNotPaused onlyRelayer {
        if (from == address(0)) {
            revert ZeroAddress();
        }
        if (provider == address(0) || provider == address(this)) {
            revert InvalidProvider(provider);
        }
        if (amount == 0) {
            revert ZeroAmount();
        }
        if (feeBps > MAX_FEE_BPS) {
            revert FeeBpsExceedsMax(feeBps, MAX_FEE_BPS);
        }

        bytes32 nonce = computeNonce(provider, feeBps, requestHash, salt);
        USDC.receiveWithAuthorization(from, address(this), amount, validAfter, validBefore, nonce, v, r, s);
        _distributeAndEmit(nonce, requestHash, from, provider, amount, feeBps);
    }

    function _distributeAndEmit(
        bytes32 nonce,
        bytes32 requestHash,
        address from,
        address provider,
        uint256 amount,
        uint16 feeBps
    ) private {
        uint256 feeAmount = (amount * uint256(feeBps)) / uint256(BPS_DENOMINATOR);
        uint256 providerAmount = amount - feeAmount;
        address treasuryAddr = treasury;

        if (providerAmount > 0) {
            SafeERC20.safeTransfer(USDC, provider, providerAmount);
        }
        if (feeAmount > 0) {
            SafeERC20.safeTransfer(USDC, treasuryAddr, feeAmount);
        }

        emit PaymentSettled(nonce, requestHash, from, provider, amount, providerAmount, feeAmount, feeBps);
    }

    /// @notice Updates the treasury address receiving platform fees.
    function setTreasury(address newTreasury) external onlyOwner {
        if (newTreasury == address(0)) {
            revert ZeroAddress();
        }
        if (newTreasury == address(this)) {
            revert InvalidTreasury(newTreasury);
        }

        address oldTreasury = treasury;
        treasury = newTreasury;

        emit TreasuryUpdated(oldTreasury, newTreasury);
    }

    /// @notice Grants or revokes relayer permission to invoke `settle`.
    function setRelayer(address relayer, bool authorized) external onlyOwner {
        if (relayer == address(0)) {
            revert ZeroAddress();
        }

        authorizedRelayers[relayer] = authorized;

        emit RelayerStatusUpdated(relayer, authorized);
    }

    /// @notice Pauses settlement operations in case of emergency.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resumes settlement operations after an emergency pause.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Recovers tokens sent accidentally directly to this contract.
    function sweepAccidentalTokens(IERC20 token, address to) external nonReentrant onlyOwner {
        if (address(token) == address(0) || to == address(0)) {
            revert ZeroAddress();
        }

        uint256 balance = token.balanceOf(address(this));
        // slither-disable-next-line incorrect-equality -- zero-balance guard only; nonzero dust is swept normally.
        if (balance == 0) {
            revert ZeroAmount();
        }

        token.safeTransfer(to, balance);

        emit TokensSwept(address(token), to, balance);
    }

    /// @notice Rejects accidental direct native ETH transfers.
    receive() external payable {
        revert NativeEthNotAccepted();
    }

    /// @notice Rejects accidental native ETH transfers or unknown function calls.
    fallback() external payable {
        revert NativeEthNotAccepted();
    }

    function _requireNonZero(address addr) private pure returns (address) {
        if (addr == address(0)) {
            revert ZeroAddress();
        }
        return addr;
    }
}

