// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";

import {DeployBaseSepolia} from "../script/DeployBaseSepolia.s.sol";
import {PaymentSplitter} from "../src/PaymentSplitter.sol";

contract DeployBaseSepoliaTest is Test {
    DeployBaseSepolia internal deployerScript;
    address internal treasury;
    address internal owner;
    address internal relayer;

    uint256 internal constant DEPLOYER_PK = 0xA11CE;

    function setUp() public {
        deployerScript = new DeployBaseSepolia();
        treasury = makeAddr("treasury");
        owner = makeAddr("owner");
        relayer = makeAddr("relayer");
    }

    function test_RevertsOnWrongChainId() public {
        vm.chainId(8_453);
        vm.expectRevert(abi.encodeWithSelector(DeployBaseSepolia.InvalidChainId.selector, 8_453, 84_532));
        deployerScript.validateParams(treasury, owner, relayer);
    }

    function test_RevertsOnZeroAddresses() public {
        vm.chainId(84_532);

        vm.expectRevert(DeployBaseSepolia.ZeroAddress.selector);
        deployerScript.validateParams(address(0), owner, relayer);

        vm.expectRevert(DeployBaseSepolia.ZeroAddress.selector);
        deployerScript.validateParams(treasury, address(0), relayer);

        vm.expectRevert(DeployBaseSepolia.ZeroAddress.selector);
        deployerScript.validateParams(treasury, owner, address(0));
    }

    function test_DeploysSuccessfullyOnBaseSepolia() public {
        vm.chainId(84_532);

        PaymentSplitter splitter = deployerScript.deploy(treasury, owner, relayer, DEPLOYER_PK);

        assertEq(address(splitter.USDC()), 0x036CbD53842c5426634e7929541eC2318f3dCF7e);
        assertEq(splitter.treasury(), treasury);
        assertEq(splitter.owner(), owner);
        assertTrue(splitter.authorizedRelayers(relayer));
        assertEq(splitter.MAX_FEE_BPS(), 500);
    }
}
