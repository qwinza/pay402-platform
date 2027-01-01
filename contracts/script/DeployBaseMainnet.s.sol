// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";

import {PaymentSplitter} from "../src/PaymentSplitter.sol";

/// @title DeployBaseMainnet
/// @notice Deploys PaymentSplitter to Base Mainnet (chainId 8453) against official Circle USDC.
/// @dev Enforces strict Multisig Safe safety assertions: treasury and owner MUST be smart contracts
///      (code.length > 0) and distinct from the hot relayer address. Never broadcast without
///      completing docs/security/mainnet-launch-checklist.md.
contract DeployBaseMainnet is Script {
    address public constant BASE_MAINNET_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    uint256 public constant BASE_MAINNET_CHAIN_ID = 8_453;

    error InvalidChainId(uint256 actual, uint256 expected);
    error ZeroAddress();
    error RelayerMatchesTreasury(address addr);
    error RelayerMatchesOwner(address addr);
    error TreasuryMustBeContract(address treasury);
    error OwnerMustBeContract(address owner);

    /// @notice Verifies all production deployment safety invariants before broadcasting.
    function validateParams(address treasury, address owner, address relayer) public view {
        if (block.chainid != BASE_MAINNET_CHAIN_ID) {
            revert InvalidChainId(block.chainid, BASE_MAINNET_CHAIN_ID);
        }
        if (treasury == address(0) || owner == address(0) || relayer == address(0)) {
            revert ZeroAddress();
        }
        if (treasury == relayer) {
            revert RelayerMatchesTreasury(relayer);
        }
        if (owner == relayer) {
            revert RelayerMatchesOwner(owner);
        }
        if (treasury.code.length == 0) {
            revert TreasuryMustBeContract(treasury);
        }
        if (owner.code.length == 0) {
            revert OwnerMustBeContract(owner);
        }
    }

    function run() external returns (PaymentSplitter splitter) {
        address owner = vm.envAddress("OWNER_ADDRESS");
        address treasury = vm.envAddress("TREASURY_ADDRESS");
        address relayer = vm.envAddress("RELAYER_ADDRESS");

        validateParams(treasury, owner, relayer);

        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(deployerKey);

        splitter = new PaymentSplitter(BASE_MAINNET_USDC, treasury, owner, relayer);

        vm.stopBroadcast();

        require(address(splitter.USDC()) == BASE_MAINNET_USDC, "DeployBaseMainnet: USDC mismatch");
        require(splitter.treasury() == treasury, "DeployBaseMainnet: treasury mismatch");
        require(splitter.owner() == owner, "DeployBaseMainnet: owner mismatch");
        require(splitter.authorizedRelayers(relayer), "DeployBaseMainnet: relayer not authorized");

        console2.log("chainId:", block.chainid);
        console2.log("USDC:", BASE_MAINNET_USDC);
        console2.log("PaymentSplitter:", address(splitter));
        console2.log("owner (Multisig Safe):", owner);
        console2.log("treasury (Multisig Safe):", treasury);
        console2.log("relayer (AWS KMS):", relayer);
    }
}

