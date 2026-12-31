// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import {PaymentSplitter} from "../src/PaymentSplitter.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

contract DummyERC20 is ERC20 {
    constructor() ERC20("Dummy", "DUM") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract PaymentSplitterTest is Test {
    PaymentSplitter internal splitter;
    MockUSDC internal usdc;

    uint256 internal constant PAYER_PK = 0xA11CE;
    address internal payer;
    address internal owner = makeAddr("owner");
    address internal newOwner = makeAddr("newOwner");
    address internal treasury = makeAddr("treasury");
    address internal newTreasury = makeAddr("newTreasury");
    address internal relayer = makeAddr("relayer");
    address internal secondRelayer = makeAddr("secondRelayer");
    address internal provider = makeAddr("provider");
    address internal attacker = makeAddr("attacker");

    uint256 internal constant INITIAL_BALANCE = 1_000_000_000_000; // 1,000,000 USDC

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

    function setUp() public {
        payer = vm.addr(PAYER_PK);
        usdc = new MockUSDC();
        splitter = new PaymentSplitter(address(usdc), treasury, owner, relayer);
        usdc.mint(payer, INITIAL_BALANCE);
        vm.warp(1_700_000_000);
    }

    struct Auth {
        uint256 validAfter;
        uint256 validBefore;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    function _signAuthorization(
        uint256 privateKey,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    ) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 structHash = keccak256(
            abi.encode(usdc.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, to, value, validAfter, validBefore, nonce)
        );
        bytes32 digest = MessageHashUtils.toTypedDataHash(usdc.DOMAIN_SEPARATOR(), structHash);
        return vm.sign(privateKey, digest);
    }

    function _signAuth(address targetProvider, uint256 value, uint16 feeBps, bytes32 requestHash, bytes32 salt)
        internal
        view
        returns (bytes32 nonce, Auth memory auth)
    {
        nonce = splitter.computeNonce(targetProvider, feeBps, requestHash, salt);
        auth.validAfter = block.timestamp - 1;
        auth.validBefore = block.timestamp + 300;
        (auth.v, auth.r, auth.s) =
            _signAuthorization(PAYER_PK, payer, address(splitter), value, auth.validAfter, auth.validBefore, nonce);
    }

    function _signAuthWithWindow(
        address targetProvider,
        uint256 value,
        uint16 feeBps,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 requestHash,
        bytes32 salt
    ) internal view returns (bytes32 nonce, Auth memory auth) {
        nonce = splitter.computeNonce(targetProvider, feeBps, requestHash, salt);
        auth.validAfter = validAfter;
        auth.validBefore = validBefore;
        (auth.v, auth.r, auth.s) =
            _signAuthorization(PAYER_PK, payer, address(splitter), value, validAfter, validBefore, nonce);
    }

    // -------------------------------------------------------------------------
    // Constructor & Initialization
    // -------------------------------------------------------------------------

    function test_ConstructorInitialState() public view {
        assertEq(address(splitter.USDC()), address(usdc));
        assertEq(splitter.treasury(), treasury);
        assertEq(splitter.owner(), owner);
        assertTrue(splitter.authorizedRelayers(relayer));
        assertEq(splitter.MAX_FEE_BPS(), 500);
        assertEq(splitter.BPS_DENOMINATOR(), 10_000);
    }

    function test_ConstructorRevertsOnZeroAddresses() public {
        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        new PaymentSplitter(address(0), treasury, owner, relayer);

        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        new PaymentSplitter(address(usdc), address(0), owner, relayer);

        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        new PaymentSplitter(address(usdc), treasury, address(0), relayer);

        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        new PaymentSplitter(address(usdc), treasury, owner, address(0));
    }

    // -------------------------------------------------------------------------
    // Canonical Nonce Formula
    // -------------------------------------------------------------------------

    function test_ComputeNonceMatchesCanonicalFormula() public view {
        bytes32 requestHash = keccak256("request-1");
        bytes32 salt = bytes32(uint256(42));
        uint16 feeBps = 150;

        bytes32 expected = keccak256(abi.encode(block.chainid, address(splitter), provider, feeBps, requestHash, salt));
        assertEq(splitter.computeNonce(provider, feeBps, requestHash, salt), expected);
    }

    function test_ComputeNonceReferenceVector() public {
        vm.chainId(84_532);
        address refSplitter = 0x1111111111111111111111111111111111111111;
        address refProvider = 0x2222222222222222222222222222222222222222;
        uint16 refFeeBps = 150;
        bytes32 refRequestHash = bytes32(uint256(0x01));
        bytes32 refSalt = bytes32(uint256(0x02));

        deployCodeTo(
            "PaymentSplitter.sol:PaymentSplitter", abi.encode(address(usdc), treasury, owner, relayer), refSplitter
        );

        bytes32 actual =
            PaymentSplitter(payable(refSplitter)).computeNonce(refProvider, refFeeBps, refRequestHash, refSalt);
        bytes32 expected =
            keccak256(abi.encode(uint256(84_532), refSplitter, refProvider, refFeeBps, refRequestHash, refSalt));
        bytes32 canonicalVector = 0xf6937c88db0f8dfb00f789887100d993ea6f36a68c752a9c7e7d272bd089135e;
        assertEq(actual, expected);
        assertEq(actual, canonicalVector);
        emit log_named_bytes32("CANONICAL_NONCE_VECTOR", actual);
    }

    // -------------------------------------------------------------------------
    // Happy Path & Fee Math
    // -------------------------------------------------------------------------

    function test_SettleZeroFeeBps() public {
        uint256 amount = 1_000_000;
        uint16 feeBps = 0;
        bytes32 requestHash = keccak256("zero-fee");
        bytes32 salt = bytes32(uint256(1));

        (bytes32 nonce, Auth memory auth) = _signAuth(provider, amount, feeBps, requestHash, salt);

        vm.expectEmit(true, true, true, true, address(splitter));
        emit PaymentSettled(nonce, requestHash, payer, provider, amount, amount, 0, feeBps);

        vm.prank(relayer);
        splitter.settle(
            payer, provider, amount, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );

        assertEq(usdc.balanceOf(provider), amount);
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(usdc.balanceOf(address(splitter)), 0);
        assertTrue(usdc.authorizationState(payer, nonce));
    }

    function test_Settle150BpsFee() public {
        uint256 amount = 1_000_000;
        uint16 feeBps = 150;
        bytes32 requestHash = keccak256("fee-150");
        bytes32 salt = bytes32(uint256(2));

        (, Auth memory auth) = _signAuth(provider, amount, feeBps, requestHash, salt);

        vm.prank(relayer);
        splitter.settle(
            payer, provider, amount, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );

        assertEq(usdc.balanceOf(provider), 985_000);
        assertEq(usdc.balanceOf(treasury), 15_000);
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    function test_SettleMax500BpsFee() public {
        uint256 amount = 1_000_000;
        uint16 feeBps = 500;
        bytes32 requestHash = keccak256("fee-500");
        bytes32 salt = bytes32(uint256(3));

        (, Auth memory auth) = _signAuth(provider, amount, feeBps, requestHash, salt);

        vm.prank(relayer);
        splitter.settle(
            payer, provider, amount, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );

        assertEq(usdc.balanceOf(provider), 950_000);
        assertEq(usdc.balanceOf(treasury), 50_000);
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    function test_SettleOneMicroUsdcNoDustLoss() public {
        uint16[3] memory fees = [uint16(0), uint16(150), uint16(500)];
        for (uint256 i = 0; i < fees.length; i++) {
            uint16 feeBps = fees[i];
            bytes32 requestHash = keccak256(abi.encode("dust", i));
            bytes32 salt = bytes32(i + 10);

            (, Auth memory auth) = _signAuth(provider, 1, feeBps, requestHash, salt);

            uint256 providerBefore = usdc.balanceOf(provider);
            uint256 treasuryBefore = usdc.balanceOf(treasury);

            vm.prank(relayer);
            splitter.settle(
                payer, provider, 1, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
            );

            assertEq(usdc.balanceOf(provider) - providerBefore, 1);
            assertEq(usdc.balanceOf(treasury) - treasuryBefore, 0);
            assertEq(usdc.balanceOf(address(splitter)), 0);
        }
    }

    // -------------------------------------------------------------------------
    // Access Control & Lifecycle
    // -------------------------------------------------------------------------

    function test_Ownable2StepTransfer() public {
        vm.prank(owner);
        splitter.transferOwnership(newOwner);

        assertEq(splitter.owner(), owner);
        assertEq(splitter.pendingOwner(), newOwner);

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        splitter.acceptOwnership();

        vm.prank(newOwner);
        splitter.acceptOwnership();

        assertEq(splitter.owner(), newOwner);
        assertEq(splitter.pendingOwner(), address(0));
    }

    function test_SetRelayerAndRevoke() public {
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        splitter.setRelayer(secondRelayer, true);

        vm.prank(owner);
        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        splitter.setRelayer(address(0), true);

        vm.prank(owner);
        vm.expectEmit(true, false, false, true, address(splitter));
        emit RelayerStatusUpdated(secondRelayer, true);
        splitter.setRelayer(secondRelayer, true);
        assertTrue(splitter.authorizedRelayers(secondRelayer));

        vm.prank(owner);
        vm.expectEmit(true, false, false, true, address(splitter));
        emit RelayerStatusUpdated(relayer, false);
        splitter.setRelayer(relayer, false);
        assertFalse(splitter.authorizedRelayers(relayer));
    }

    function test_SetTreasury() public {
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        splitter.setTreasury(newTreasury);

        vm.prank(owner);
        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        splitter.setTreasury(address(0));

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PaymentSplitter.InvalidTreasury.selector, address(splitter)));
        splitter.setTreasury(address(splitter));

        vm.prank(owner);
        vm.expectEmit(true, true, false, false, address(splitter));
        emit TreasuryUpdated(treasury, newTreasury);
        splitter.setTreasury(newTreasury);
        assertEq(splitter.treasury(), newTreasury);
    }

    function test_PauseAndUnpause() public {
        uint256 amount = 500_000;
        uint16 feeBps = 150;
        bytes32 requestHash = keccak256("pause-test");
        bytes32 salt = bytes32(uint256(77));
        (, Auth memory auth) = _signAuth(provider, amount, feeBps, requestHash, salt);

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        splitter.pause();

        vm.prank(owner);
        splitter.pause();

        vm.prank(relayer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        splitter.settle(
            payer, provider, amount, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        splitter.unpause();

        vm.prank(owner);
        splitter.unpause();

        vm.prank(relayer);
        splitter.settle(
            payer, provider, amount, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    function test_SweepAccidentalTokens() public {
        DummyERC20 dummy = new DummyERC20();
        dummy.mint(address(splitter), 1234);
        usdc.mint(address(splitter), 500);

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        splitter.sweepAccidentalTokens(dummy, treasury);

        vm.prank(owner);
        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        splitter.sweepAccidentalTokens(DummyERC20(address(0)), treasury);

        vm.prank(owner);
        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        splitter.sweepAccidentalTokens(dummy, address(0));

        vm.prank(owner);
        vm.expectEmit(true, true, false, true, address(splitter));
        emit TokensSwept(address(dummy), treasury, 1234);
        splitter.sweepAccidentalTokens(dummy, treasury);
        assertEq(dummy.balanceOf(treasury), 1234);
        assertEq(dummy.balanceOf(address(splitter)), 0);

        vm.prank(owner);
        vm.expectRevert(PaymentSplitter.ZeroAmount.selector);
        splitter.sweepAccidentalTokens(dummy, treasury);

        vm.prank(owner);
        splitter.sweepAccidentalTokens(usdc, treasury);
        assertEq(usdc.balanceOf(treasury), 500);
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    // -------------------------------------------------------------------------
    // Security Attack Simulations
    // -------------------------------------------------------------------------

    function test_Attack_UnauthorizedRelayerReverts() public {
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(PaymentSplitter.UnauthorizedRelayer.selector, attacker));
        splitter.settle(
            payer,
            provider,
            1_000_000,
            150,
            block.timestamp - 1,
            block.timestamp + 300,
            keccak256("unauth"),
            bytes32(uint256(1)),
            27,
            bytes32(0),
            bytes32(0)
        );
    }

    function test_Attack_DirectReceiveWithAuthorizationFrontRunReverts() public {
        uint256 amount = 1_000_000;
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 300;
        bytes32 nonce = splitter.computeNonce(provider, 150, keccak256("frontrun"), bytes32(uint256(1)));
        (uint8 v, bytes32 r, bytes32 s) =
            _signAuthorization(PAYER_PK, payer, address(splitter), amount, validAfter, validBefore, nonce);

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(MockUSDC.CallerMustBePayee.selector, attacker, address(splitter)));
        usdc.receiveWithAuthorization(payer, address(splitter), amount, validAfter, validBefore, nonce, v, r, s);
    }

    function test_Attack_RogueRelayerProviderRedirectionReverts() public {
        uint256 amount = 1_000_000;
        uint16 feeBps = 150;
        bytes32 requestHash = keccak256("redirect-provider");
        bytes32 salt = bytes32(uint256(99));

        (, Auth memory auth) = _signAuth(provider, amount, feeBps, requestHash, salt);

        // Relayer attempts to substitute `attacker` as `provider`.
        vm.prank(relayer);
        vm.expectRevert();
        splitter.settle(
            payer, attacker, amount, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );

        assertEq(usdc.balanceOf(attacker), 0);
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    function test_Attack_RogueRelayerFeeTamperingReverts() public {
        uint256 amount = 1_000_000;
        bytes32 requestHash = keccak256("tamper-fee");
        bytes32 salt = bytes32(uint256(100));

        (, Auth memory auth) = _signAuth(provider, amount, 150, requestHash, salt);

        // Relayer attempts to raise fee from 150 bps to 500 bps.
        vm.prank(relayer);
        vm.expectRevert();
        splitter.settle(
            payer, provider, amount, 500, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );

        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    function test_Attack_ReplayAuthorizationReverts() public {
        uint256 amount = 1_000_000;
        uint16 feeBps = 150;
        bytes32 requestHash = keccak256("replay");
        bytes32 salt = bytes32(uint256(101));

        (bytes32 nonce, Auth memory auth) = _signAuth(provider, amount, feeBps, requestHash, salt);

        vm.prank(relayer);
        splitter.settle(
            payer, provider, amount, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(MockUSDC.AuthorizationAlreadyUsed.selector, payer, nonce));
        splitter.settle(
            payer, provider, amount, feeBps, auth.validAfter, auth.validBefore, requestHash, salt, auth.v, auth.r, auth.s
        );
    }

    function test_Attack_TimeWindowEnforced() public {
        uint256 amount = 1_000_000;
        uint16 feeBps = 150;
        bytes32 requestHash = keccak256("time-window");

        // Not yet valid: block.timestamp <= validAfter
        {
            bytes32 salt1 = bytes32(uint256(201));
            (, Auth memory auth1) = _signAuthWithWindow(
                provider, amount, feeBps, block.timestamp, block.timestamp + 300, requestHash, salt1
            );

            vm.prank(relayer);
            vm.expectRevert(
                abi.encodeWithSelector(MockUSDC.AuthorizationNotYetValid.selector, block.timestamp, auth1.validAfter)
            );
            splitter.settle(
                payer,
                provider,
                amount,
                feeBps,
                auth1.validAfter,
                auth1.validBefore,
                requestHash,
                salt1,
                auth1.v,
                auth1.r,
                auth1.s
            );
        }

        // Expired: block.timestamp >= validBefore
        {
            bytes32 salt2 = bytes32(uint256(202));
            (, Auth memory auth2) = _signAuthWithWindow(
                provider, amount, feeBps, block.timestamp - 300, block.timestamp, requestHash, salt2
            );

            vm.prank(relayer);
            vm.expectRevert(
                abi.encodeWithSelector(MockUSDC.AuthorizationExpired.selector, block.timestamp, auth2.validBefore)
            );
            splitter.settle(
                payer,
                provider,
                amount,
                feeBps,
                auth2.validAfter,
                auth2.validBefore,
                requestHash,
                salt2,
                auth2.v,
                auth2.r,
                auth2.s
            );
        }
    }

    function test_Attack_InputValidationAndNativeEthRejection() public {
        uint256 validAfter = block.timestamp - 1;
        uint256 validBefore = block.timestamp + 300;

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(PaymentSplitter.FeeBpsExceedsMax.selector, uint16(501), uint16(500)));
        splitter.settle(payer, provider, 1_000_000, 501, validAfter, validBefore, bytes32(0), bytes32(0), 27, 0, 0);

        vm.prank(relayer);
        vm.expectRevert(PaymentSplitter.ZeroAmount.selector);
        splitter.settle(payer, provider, 0, 150, validAfter, validBefore, bytes32(0), bytes32(0), 27, 0, 0);

        vm.prank(relayer);
        vm.expectRevert(PaymentSplitter.ZeroAddress.selector);
        splitter.settle(address(0), provider, 1_000_000, 150, validAfter, validBefore, bytes32(0), bytes32(0), 27, 0, 0);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(PaymentSplitter.InvalidProvider.selector, address(0)));
        splitter.settle(payer, address(0), 1_000_000, 150, validAfter, validBefore, bytes32(0), bytes32(0), 27, 0, 0);

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(PaymentSplitter.InvalidProvider.selector, address(splitter)));
        splitter.settle(
            payer, address(splitter), 1_000_000, 150, validAfter, validBefore, bytes32(0), bytes32(0), 27, 0, 0
        );

        // Native ETH rejection (receive & fallback)
        vm.deal(attacker, 1 ether);
        vm.prank(attacker);
        (bool okReceive, bytes memory retReceive) = address(splitter).call{value: 0.1 ether}("");
        assertFalse(okReceive);
        assertEq(bytes4(retReceive), PaymentSplitter.NativeEthNotAccepted.selector);

        vm.prank(attacker);
        (bool okFallback, bytes memory retFallback) =
            address(splitter).call{value: 0.1 ether}(abi.encodeWithSignature("nonExistentFunction()"));
        assertFalse(okFallback);
        assertEq(bytes4(retFallback), PaymentSplitter.NativeEthNotAccepted.selector);
    }

    function test_ComputeNonceCrossContractAndChainBinding() public view {
        bytes32 req = keccak256("cross-domain");
        bytes32 salt = bytes32(uint256(55));
        bytes32 localNonce = splitter.computeNonce(provider, 150, req, salt);

        bytes32 otherChainNonce =
            keccak256(abi.encode(block.chainid + 1, address(splitter), provider, uint16(150), req, salt));
        bytes32 otherContractNonce =
            keccak256(abi.encode(block.chainid, address(0xBEEF), provider, uint16(150), req, salt));

        assertTrue(localNonce != otherChainNonce);
        assertTrue(localNonce != otherContractNonce);
    }

    // -------------------------------------------------------------------------
    // Fuzz Test (1,000 runs configured in foundry.toml)
    // -------------------------------------------------------------------------

    function testFuzz_SettleConservation(uint96 amount, uint16 feeBps, bytes32 requestHash, bytes32 salt) public {
        uint256 boundedAmount = bound(uint256(amount), 1, 1e15);
        uint16 boundedFeeBps = uint16(bound(uint256(feeBps), 0, 500));

        if (usdc.balanceOf(payer) < boundedAmount) {
            usdc.mint(payer, boundedAmount);
        }

        (, Auth memory auth) = _signAuth(provider, boundedAmount, boundedFeeBps, requestHash, salt);

        uint256 providerBefore = usdc.balanceOf(provider);
        uint256 treasuryBefore = usdc.balanceOf(treasury);

        vm.prank(relayer);
        splitter.settle(
            payer,
            provider,
            boundedAmount,
            boundedFeeBps,
            auth.validAfter,
            auth.validBefore,
            requestHash,
            salt,
            auth.v,
            auth.r,
            auth.s
        );

        uint256 providerDelta = usdc.balanceOf(provider) - providerBefore;
        uint256 treasuryDelta = usdc.balanceOf(treasury) - treasuryBefore;

        assertEq(providerDelta + treasuryDelta, boundedAmount);
        assertEq(usdc.balanceOf(address(splitter)), 0);
        assertEq(treasuryDelta, (boundedAmount * uint256(boundedFeeBps)) / 10_000);
        assertLe(treasuryDelta, (boundedAmount * 500) / 10_000);
    }
}

