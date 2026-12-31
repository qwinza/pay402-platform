// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";

import {PaymentSplitter} from "../src/PaymentSplitter.sol";

/// @title DeployBaseSepolia
/// @notice Deploys PaymentSplitter to Base Sepolia (chainId 84532) against official Circle USDC.
/// @dev Strictly reads deployer key and role addresses from environment variables (zero hardcoded keys).
contract DeployBaseSepolia is Script {
    address internal constant BASE_SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;

    function run() external returns (PaymentSplitter splitter) {
        require(block.chainid == 84_532, "DeployBaseSepolia: chainId must be 84532");

        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address owner = vm.envAddress("OWNER_ADDRESS");
        address treasury = vm.envAddress("TREASURY_ADDRESS");
        address relayer = vm.envAddress("RELAYER_ADDRESS");

        vm.startBroadcast(deployerKey);

        splitter = new PaymentSplitter(BASE_SEPOLIA_USDC, treasury, owner, relayer);

        vm.stopBroadcast();

        console2.log("chainId:", block.chainid);
        console2.log("USDC:", BASE_SEPOLIA_USDC);
        console2.log("PaymentSplitter:", address(splitter));
        console2.log("owner:", owner);
        console2.log("treasury:", treasury);
        console2.log("relayer:", relayer);
    }
}

