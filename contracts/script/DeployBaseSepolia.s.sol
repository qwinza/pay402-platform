// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";

import {PaymentSplitter} from "../src/PaymentSplitter.sol";

/// @title DeployBaseSepolia
/// @notice Deploys PaymentSplitter to Base Sepolia (chainId 84532) against official Circle USDC.
/// @dev Strictly reads deployer key and role addresses from environment variables (zero hardcoded keys).
contract DeployBaseSepolia is Script {
    address public constant BASE_SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84_532;

    error InvalidChainId(uint256 actual, uint256 expected);
    error ZeroAddress();

    /// @notice Verifies Base Sepolia deployment invariants before broadcasting.
    function validateParams(address treasury, address owner, address relayer) public view {
        if (block.chainid != BASE_SEPOLIA_CHAIN_ID) {
            revert InvalidChainId(block.chainid, BASE_SEPOLIA_CHAIN_ID);
        }
        if (treasury == address(0) || owner == address(0) || relayer == address(0)) {
            revert ZeroAddress();
        }
    }

    /// @notice Deploys PaymentSplitter after validating Base Sepolia invariants.
    function deploy(address treasury, address owner, address relayer, uint256 deployerKey)
        public
        returns (PaymentSplitter splitter)
    {
        validateParams(treasury, owner, relayer);

        vm.startBroadcast(deployerKey);

        splitter = new PaymentSplitter(BASE_SEPOLIA_USDC, treasury, owner, relayer);

        vm.stopBroadcast();

        require(address(splitter.USDC()) == BASE_SEPOLIA_USDC, "DeployBaseSepolia: USDC mismatch");
        require(splitter.treasury() == treasury, "DeployBaseSepolia: treasury mismatch");
        require(splitter.owner() == owner, "DeployBaseSepolia: owner mismatch");
        require(splitter.authorizedRelayers(relayer), "DeployBaseSepolia: relayer not authorized");

        console2.log("chainId:", block.chainid);
        console2.log("USDC:", BASE_SEPOLIA_USDC);
        console2.log("PaymentSplitter:", address(splitter));
        console2.log("owner:", owner);
        console2.log("treasury:", treasury);
        console2.log("relayer:", relayer);
    }

    function run() external returns (PaymentSplitter splitter) {
        address owner = vm.envAddress("OWNER_ADDRESS");
        address treasury = vm.envAddress("TREASURY_ADDRESS");
        address relayer = vm.envAddress("RELAYER_ADDRESS");
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");

        splitter = deploy(treasury, owner, relayer, deployerKey);
    }
}

