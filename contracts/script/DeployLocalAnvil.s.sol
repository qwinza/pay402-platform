// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";

import {PaymentSplitter} from "../src/PaymentSplitter.sol";
import {MockUSDC} from "../test/mocks/MockUSDC.sol";

/// @title DeployLocalAnvil
/// @notice Deploys MockUSDC and PaymentSplitter to local Anvil (`127.0.0.1:8545`).
/// @dev Uses ONLY Anvil's well-known public local development keys when env vars are unset.
contract DeployLocalAnvil is Script {
    // Public Anvil dev account #0 private key (local chain only — NEVER use on mainnet/testnet).
    uint256 internal constant DEFAULT_ANVIL_PK = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    // Public Anvil dev account #1 (treasury).
    address internal constant DEFAULT_TREASURY = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    // Public Anvil dev account #2 (relayer).
    address internal constant DEFAULT_RELAYER = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC;
    // Public Anvil dev account #3 (local test payer).
    address internal constant DEFAULT_TEST_PAYER = 0x90F79bf6EB2c4f870365E785982E1f101E93b906;

    function run() external returns (MockUSDC usdc, PaymentSplitter splitter) {
        require(block.chainid == 84_532 || block.chainid == 31_337, "DeployLocalAnvil: unsupported chainId");

        uint256 deployerKey = vm.envOr("ANVIL_PRIVATE_KEY", DEFAULT_ANVIL_PK);
        address deployer = vm.addr(deployerKey);
        address owner = vm.envOr("OWNER_ADDRESS", deployer);
        address treasury = vm.envOr("TREASURY_ADDRESS", DEFAULT_TREASURY);
        address relayer = vm.envOr("RELAYER_ADDRESS", DEFAULT_RELAYER);
        address testPayer = vm.envOr("TEST_PAYER_ADDRESS", DEFAULT_TEST_PAYER);

        vm.startBroadcast(deployerKey);

        usdc = new MockUSDC();
        splitter = new PaymentSplitter(address(usdc), treasury, owner, relayer);
        usdc.mint(testPayer, 10_000_000_000); // 10,000 MockUSDC

        vm.stopBroadcast();

        console2.log("chainId:", block.chainid);
        console2.log("MockUSDC:", address(usdc));
        console2.log("PaymentSplitter:", address(splitter));
        console2.log("owner:", owner);
        console2.log("treasury:", treasury);
        console2.log("relayer:", relayer);
        console2.log("testPayer (minted 10,000 USDC):", testPayer);
    }
}

