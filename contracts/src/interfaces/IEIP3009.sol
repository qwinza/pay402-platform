// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title IEIP3009
/// @notice Minimal interface for Circle USDC FiatTokenV2 EIP-3009 `receiveWithAuthorization`.
interface IEIP3009 is IERC20 {
    /// @notice Receives a transfer with a signed authorization from the payer.
    /// @dev MUST verify `msg.sender == to` to prevent mempool front-running.
    /// @param from Payer's address (authorizer).
    /// @param to Payee's address (MUST equal `msg.sender`).
    /// @param value Amount to transfer in smallest token units (micro-USDC).
    /// @param validAfter Timestamp after which the authorization is valid (exclusive).
    /// @param validBefore Timestamp before which the authorization is valid (exclusive).
    /// @param nonce Unique 32-byte authorization nonce.
    /// @param v Recovery identifier of the EIP-712 signature.
    /// @param r First 32 bytes of the EIP-712 signature.
    /// @param s Second 32 bytes of the EIP-712 signature.
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;

    /// @notice Returns true if `nonce` has already been used or canceled for `authorizer`.
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}

