// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";

import {DeployBaseMainnet} from "../script/DeployBaseMainnet.s.sol";
import {PaymentSplitter} from "../src/PaymentSplitter.sol";

contract MockSafe {}

contract DeployBaseMainnetTest is Test {
    DeployBaseMainnet internal deployerScript;
    MockSafe internal treasurySafe;
    MockSafe internal ownerSafe;
    address internal relayerEoa;

    uint256 internal constant DEPLOYER_PK = 0xA11CE;

    function setUp() public {
        deployerScript = new DeployBaseMainnet();
        treasurySafe = new MockSafe();
        ownerSafe = new MockSafe();
        relayerEoa = makeAddr("relayer");
    }

    function test_RevertsOnWrongChainId() public {
        vm.chainId(84_532);
        vm.expectRevert(abi.encodeWithSelector(DeployBaseMainnet.InvalidChainId.selector, 84_532, 8_453));
        deployerScript.validateParams(address(treasurySafe), address(ownerSafe), relayerEoa);
    }

    function test_RevertsOnZeroAddresses() public {
        vm.chainId(8_453);

        vm.expectRevert(DeployBaseMainnet.ZeroAddress.selector);
        deployerScript.validateParams(address(0), address(ownerSafe), relayerEoa);

        vm.expectRevert(DeployBaseMainnet.ZeroAddress.selector);
        deployerScript.validateParams(address(treasurySafe), address(0), relayerEoa);

        vm.expectRevert(DeployBaseMainnet.ZeroAddress.selector);
        deployerScript.validateParams(address(treasurySafe), address(ownerSafe), address(0));
    }

    function test_RevertsWhenRelayerEqualsTreasuryOrOwner() public {
        vm.chainId(8_453);

        vm.expectRevert(
            abi.encodeWithSelector(DeployBaseMainnet.RelayerMatchesTreasury.selector, address(treasurySafe))
        );
        deployerScript.validateParams(address(treasurySafe), address(ownerSafe), address(treasurySafe));

        vm.expectRevert(abi.encodeWithSelector(DeployBaseMainnet.RelayerMatchesOwner.selector, address(ownerSafe)));
        deployerScript.validateParams(address(treasurySafe), address(ownerSafe), address(ownerSafe));
    }

    function test_RevertsWhenTreasuryOrOwnerIsEOA() public {
        vm.chainId(8_453);
        address eoa = makeAddr("single-eoa");

        vm.expectRevert(abi.encodeWithSelector(DeployBaseMainnet.TreasuryMustBeContract.selector, eoa));
        deployerScript.validateParams(eoa, address(ownerSafe), relayerEoa);

        vm.expectRevert(abi.encodeWithSelector(DeployBaseMainnet.OwnerMustBeContract.selector, eoa));
        deployerScript.validateParams(address(treasurySafe), eoa, relayerEoa);
    }

    function test_DeploysSuccessfullyOnBaseMainnetWithMockSafes() public {
        vm.chainId(8_453);
        vm.setEnv("DEPLOYER_PRIVATE_KEY", vm.toString(DEPLOYER_PK));
        vm.setEnv("OWNER_ADDRESS", vm.toString(address(ownerSafe)));
        vm.setEnv("TREASURY_ADDRESS", vm.toString(address(treasurySafe)));
        vm.setEnv("RELAYER_ADDRESS", vm.toString(relayerEoa));

        PaymentSplitter splitter = deployerScript.run();

        assertEq(address(splitter.USDC()), 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);
        assertEq(splitter.treasury(), address(treasurySafe));
        assertEq(splitter.owner(), address(ownerSafe));
        assertTrue(splitter.authorizedRelayers(relayerEoa));
        assertEq(splitter.MAX_FEE_BPS(), 500);
    }
}

