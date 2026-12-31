// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import {PaymentSplitter} from "../src/PaymentSplitter.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

contract PaymentSplitterHandler is Test {
    PaymentSplitter public immutable splitter;
    MockUSDC public immutable usdc;

    address public immutable owner;
    address public immutable relayer;
    uint256 internal immutable payerPk;
    address public immutable payer;

    address[] public providers;
    address[] public treasuries;

    uint256 public ghostTotalSettled;
    uint256 public ghostTotalProviderReceived;
    uint256 public ghostTotalTreasuryReceived;
    uint256 public ghostSettleCount;
    uint256 internal saltCounter;

    constructor(
        PaymentSplitter splitter_,
        MockUSDC usdc_,
        address owner_,
        address relayer_,
        uint256 payerPk_,
        address[] memory providers_,
        address[] memory treasuries_
    ) {
        splitter = splitter_;
        usdc = usdc_;
        owner = owner_;
        relayer = relayer_;
        payerPk = payerPk_;
        payer = vm.addr(payerPk_);
        providers = providers_;
        treasuries = treasuries_;
    }

    function settle(uint96 rawAmount, uint16 rawFeeBps, uint256 providerSeed, bytes32 requestHash) external {
        if (splitter.paused()) {
            return;
        }

        uint256 amount = bound(uint256(rawAmount), 1, 1e12);
        uint16 feeBps = uint16(bound(uint256(rawFeeBps), 0, splitter.MAX_FEE_BPS()));
        address provider = providers[providerSeed % providers.length];
        address currentTreasury = splitter.treasury();

        if (usdc.balanceOf(payer) < amount) {
            usdc.mint(payer, amount);
        }

        saltCounter += 1;
        bytes32 salt = bytes32(saltCounter);

        uint256 providerBefore = usdc.balanceOf(provider);
        uint256 treasuryBefore = usdc.balanceOf(currentTreasury);

        _executeSettle(provider, amount, feeBps, requestHash, salt);

        ghostTotalSettled += amount;
        ghostTotalProviderReceived += usdc.balanceOf(provider) - providerBefore;
        ghostTotalTreasuryReceived += usdc.balanceOf(currentTreasury) - treasuryBefore;
        ghostSettleCount += 1;
    }

    function _executeSettle(address provider, uint256 amount, uint16 feeBps, bytes32 requestHash, bytes32 salt)
        private
    {
        bytes32 nonce = splitter.computeNonce(provider, feeBps, requestHash, salt);
        bytes32 digest = MessageHashUtils.toTypedDataHash(
            usdc.DOMAIN_SEPARATOR(),
            keccak256(
                abi.encode(
                    usdc.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                    payer,
                    address(splitter),
                    amount,
                    block.timestamp - 1,
                    block.timestamp + 300,
                    nonce
                )
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerPk, digest);

        vm.prank(relayer);
        splitter.settle(
            payer, provider, amount, feeBps, block.timestamp - 1, block.timestamp + 300, requestHash, salt, v, r, s
        );
    }

    function togglePause() external {
        bool isPaused = splitter.paused();
        vm.prank(owner);
        if (isPaused) {
            splitter.unpause();
        } else {
            splitter.pause();
        }
    }

    function rotateTreasury(uint256 treasurySeed) external {
        address nextTreasury = treasuries[treasurySeed % treasuries.length];
        vm.prank(owner);
        splitter.setTreasury(nextTreasury);
    }
}

contract PaymentSplitterInvariantTest is StdInvariant, Test {
    PaymentSplitter internal splitter;
    MockUSDC internal usdc;
    PaymentSplitterHandler internal handler;

    uint256 internal constant PAYER_PK = 0xB0B;
    address internal owner = makeAddr("invOwner");
    address internal relayer = makeAddr("invRelayer");

    function setUp() public {
        address[] memory providers = new address[](3);
        providers[0] = makeAddr("providerA");
        providers[1] = makeAddr("providerB");
        providers[2] = makeAddr("providerC");

        address[] memory treasuries = new address[](3);
        treasuries[0] = makeAddr("treasuryA");
        treasuries[1] = makeAddr("treasuryB");
        treasuries[2] = makeAddr("treasuryC");

        usdc = new MockUSDC();
        splitter = new PaymentSplitter(address(usdc), treasuries[0], owner, relayer);
        usdc.mint(vm.addr(PAYER_PK), 1e18);
        vm.warp(1_700_000_000);

        handler = new PaymentSplitterHandler(splitter, usdc, owner, relayer, PAYER_PK, providers, treasuries);
        targetContract(address(handler));

        bytes4[] memory selectors = new bytes4[](3);
        selectors[0] = handler.settle.selector;
        selectors[1] = handler.togglePause.selector;
        selectors[2] = handler.rotateTreasury.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function invariant_ZeroUsdcBalanceAtRest() public view {
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    function invariant_TotalValueConserved() public view {
        assertEq(
            handler.ghostTotalSettled(), handler.ghostTotalProviderReceived() + handler.ghostTotalTreasuryReceived()
        );
    }
}

