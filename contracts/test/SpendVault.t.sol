// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SpendVault} from "../src/SpendVault.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

interface Vm {
    function prank(address msgSender) external;
    function expectRevert(bytes calldata revertData) external;
    function warp(uint256 timestamp) external;
}

abstract contract Test {
    Vm internal constant vm =
        Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function assertEq(uint256 a, uint256 b) internal pure {
        require(a == b, "assertEq(uint256) failed");
    }

    function assertEq(address a, address b) internal pure {
        require(a == b, "assertEq(address) failed");
    }

    function assertEq(bool a, bool b) internal pure {
        require(a == b, "assertEq(bool) failed");
    }

    function expectRevertWith(bytes4 selector) internal {
        vm.expectRevert(abi.encodePacked(selector));
    }

    function expectRevertWith(bytes4 selector, uint256 a) internal {
        vm.expectRevert(abi.encodeWithSelector(selector, a));
    }

    function expectRevertWith(bytes4 selector, uint256 a, uint256 b) internal {
        vm.expectRevert(abi.encodeWithSelector(selector, a, b));
    }

    function expectRevertWith(bytes4 selector, uint256 a, uint256 b, uint256 c) internal {
        vm.expectRevert(abi.encodeWithSelector(selector, a, b, c));
    }

    function expectRevertAddress(bytes4 selector, address a) internal {
        vm.expectRevert(abi.encodeWithSelector(selector, a));
    }

    function expectRevertAddressAmount(bytes4 selector, address a, uint256 amount) internal {
        vm.expectRevert(abi.encodeWithSelector(selector, a, amount));
    }
}

contract SpendVaultTest is Test {
    MockUSDC token;
    SpendVault vault;

    address constant OWNER = address(0xA11CE);
    address constant OPERATOR = address(0xB0B);
    address constant OTHER_OPERATOR = address(0xB0B2);
    address constant ALICE = address(0xA11);
    address constant BOB = address(0xB0B1);
    address constant CAROL = address(0xCA201);

    uint256 constant ONE = 1_000_000; // 1 USDC (6 decimals)
    uint256 constant DAY_START = 1_700_000_000; // 2023-11-14T22:13:20Z
    bytes32 constant REF = keccak256("pay_abc123");

    function setUp() public {
        vm.warp(DAY_START);
        token = new MockUSDC();
        vault = new SpendVault(address(token), OWNER, OPERATOR, 5 * ONE, 8 * ONE, 2 * ONE);
        token.mint(address(vault), 100 * ONE);
    }

    function payAs(address who, address to, uint256 amount) internal {
        vm.prank(who);
        vault.pay(to, amount, REF);
    }

    function ownerPayAs(address who, address to, uint256 amount) internal {
        vm.prank(who);
        vault.ownerPay(to, amount, REF);
    }

    // ------------------------------------------------------------- setup --

    function testConstructorStoresPolicy() public view {
        assertEq(vault.asset(), address(token));
        assertEq(vault.owner(), OWNER);
        assertEq(vault.operator(), OPERATOR);
        assertEq(vault.perTransactionMax(), 5 * ONE);
        assertEq(vault.dailyMax(), 8 * ONE);
        assertEq(vault.approvalAbove(), 2 * ONE);
        assertEq(vault.paused(), false);
        assertEq(vault.allowlistCount(), 0);
        assertEq(vault.spentToday(), 0);
    }

    function testConstructorRejectsBadInput() public {
        vm.expectRevert(abi.encodePacked(SpendVault.ZeroAddress.selector));
        new SpendVault(address(0), OWNER, OPERATOR, 5 * ONE, 8 * ONE, 2 * ONE);
        vm.expectRevert(abi.encodePacked(SpendVault.ZeroAddress.selector));
        new SpendVault(address(token), address(0), OPERATOR, 5 * ONE, 8 * ONE, 2 * ONE);
        vm.expectRevert(abi.encodePacked(SpendVault.ZeroAddress.selector));
        new SpendVault(address(token), OWNER, address(0), 5 * ONE, 8 * ONE, 2 * ONE);
        vm.expectRevert(abi.encodePacked(SpendVault.BadPolicy.selector));
        new SpendVault(address(token), OWNER, OPERATOR, 0, 8 * ONE, 2 * ONE);
        vm.expectRevert(abi.encodePacked(SpendVault.BadPolicy.selector));
        new SpendVault(address(token), OWNER, OPERATOR, 5 * ONE, 0, 2 * ONE);
        vm.expectRevert(abi.encodePacked(SpendVault.BadPolicy.selector));
        new SpendVault(address(token), OWNER, OPERATOR, 5 * ONE, 8 * ONE, 5 * ONE + 1);
    }

    // ---------------------------------------------------------- operator --

    function testOperatorPaysWithinLimits() public {
        payAs(OPERATOR, ALICE, 1 * ONE);
        assertEq(token.balanceOf(ALICE), 1 * ONE);
        assertEq(token.balanceOf(address(vault)), 99 * ONE);
        (uint256 day, uint256 spent) = vault.today();
        assertEq(day, DAY_START / 86400);
        assertEq(spent, 1 * ONE);
        assertEq(vault.spentToday(), 1 * ONE);
    }

    function testOperatorRefusedAboveApprovalLineAndAllowedAtIt() public {
        expectRevertWith(SpendVault.ApprovalRequired.selector, 2 * ONE + 1, 2 * ONE);
        payAs(OPERATOR, ALICE, 2 * ONE + 1);
        assertEq(token.balanceOf(ALICE), 0);
        assertEq(vault.spentToday(), 0);

        payAs(OPERATOR, ALICE, 2 * ONE); // exactly on the line: no approval needed
        assertEq(token.balanceOf(ALICE), 2 * ONE);
        assertEq(vault.spentToday(), 2 * ONE);
    }

    function testOperatorRefusedAbovePerTransactionCap() public {
        expectRevertWith(SpendVault.OverPerTransactionCap.selector, 5 * ONE + 1, 5 * ONE);
        payAs(OPERATOR, ALICE, 5 * ONE + 1);
        assertEq(vault.spentToday(), 0);
    }

    function testNonOperatorCannotCallPay() public {
        expectRevertWith(SpendVault.NotOperator.selector);
        payAs(ALICE, ALICE, 1 * ONE);
        expectRevertWith(SpendVault.NotOperator.selector);
        payAs(OWNER, ALICE, 1 * ONE);
        expectRevertWith(SpendVault.NotOperator.selector);
        payAs(OTHER_OPERATOR, ALICE, 1 * ONE);
    }

    // ------------------------------------------------------------- owner --

    function testOwnerPaysAboveApprovalLine() public {
        ownerPayAs(OWNER, BOB, 5 * ONE);
        assertEq(token.balanceOf(BOB), 5 * ONE);
        assertEq(vault.spentToday(), 5 * ONE);
    }

    function testOwnerPayStillBoundByHardCapsAndLists() public {
        ownerPayAs(OWNER, BOB, 5 * ONE);
        ownerPayAs(OWNER, BOB, 3 * ONE); // total 8: the daily cap
        assertEq(vault.spentToday(), 8 * ONE);

        expectRevertWith(SpendVault.OverDailyCap.selector, 8 * ONE, 1, 8 * ONE);
        ownerPayAs(OWNER, BOB, 1);
        expectRevertWith(SpendVault.OverPerTransactionCap.selector, 6 * ONE, 5 * ONE);
        ownerPayAs(OWNER, BOB, 6 * ONE);

        vm.prank(OWNER);
        vault.setAllowlist(BOB, true);
        vm.warp(DAY_START + 86400); // new day
        expectRevertAddress(SpendVault.RecipientNotAllowed.selector, ALICE);
        ownerPayAs(OWNER, ALICE, 1 * ONE);
        ownerPayAs(OWNER, BOB, 1 * ONE);
        assertEq(token.balanceOf(BOB), 9 * ONE);
    }

    function testNonOwnerCannotCallOwnerFunctions() public {
        expectRevertWith(SpendVault.NotOwner.selector);
        ownerPayAs(OPERATOR, BOB, 1 * ONE);
        expectRevertWith(SpendVault.NotOwner.selector);
        ownerPayAs(ALICE, BOB, 1 * ONE);

        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodePacked(SpendVault.NotOwner.selector));
        vault.setPolicy(1 * ONE, 1 * ONE, 1 * ONE);
        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodePacked(SpendVault.NotOwner.selector));
        vault.setPaused(true);
        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodePacked(SpendVault.NotOwner.selector));
        vault.setOperator(OPERATOR);
        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodePacked(SpendVault.NotOwner.selector));
        vault.setAllowlist(ALICE, true);
        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodePacked(SpendVault.NotOwner.selector));
        vault.setDenylist(ALICE, true);
        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodePacked(SpendVault.NotOwner.selector));
        vault.transferOwnership(OPERATOR);
        vm.prank(OPERATOR);
        vm.expectRevert(abi.encodePacked(SpendVault.NotOwner.selector));
        vault.sweep(ALICE, 1 * ONE);
    }

    // -------------------------------------------------------- daily cap --

    function testDailyCapAccumulatesAcrossBothCallersAndResetsNextDay() public {
        payAs(OPERATOR, ALICE, 2 * ONE); // 2
        ownerPayAs(OWNER, BOB, 5 * ONE); // 7
        payAs(OPERATOR, ALICE, 1 * ONE); // 8, at the cap
        assertEq(vault.spentToday(), 8 * ONE);

        expectRevertWith(SpendVault.OverDailyCap.selector, 8 * ONE, 1, 8 * ONE);
        payAs(OPERATOR, ALICE, 1);
        expectRevertWith(SpendVault.OverDailyCap.selector, 8 * ONE, 1, 8 * ONE);
        ownerPayAs(OWNER, BOB, 1);

        // Next UTC day: the daily counter starts from zero again.
        vm.warp(DAY_START + 86400);
        (uint256 day, uint256 spent) = vault.today();
        assertEq(day, DAY_START / 86400 + 1);
        assertEq(spent, 0);
        payAs(OPERATOR, ALICE, 2 * ONE);
        assertEq(token.balanceOf(ALICE), 5 * ONE);
        (, spent) = vault.today();
        assertEq(spent, 2 * ONE);
    }

    // ------------------------------------------------------------ pause --

    function testPauseBlocksOperatorAndOwnerUntilUnpaused() public {
        vm.prank(OWNER);
        vault.setPaused(true);
        assertEq(vault.paused(), true);

        expectRevertWith(SpendVault.VaultPaused.selector);
        payAs(OPERATOR, ALICE, 1 * ONE);
        expectRevertWith(SpendVault.VaultPaused.selector);
        ownerPayAs(OWNER, ALICE, 1 * ONE);
        assertEq(vault.spentToday(), 0);

        vm.prank(OWNER);
        vault.setPaused(false);
        payAs(OPERATOR, ALICE, 1 * ONE);
        assertEq(token.balanceOf(ALICE), 1 * ONE);
    }

    // ---------------------------------------------------------- lists ----

    function testAllowlistEnforcedWhenNotEmptyAndWhenLastEntryRemovedOpenAgain() public {
        vm.prank(OWNER);
        vault.setAllowlist(ALICE, true);
        assertEq(vault.allowlistCount(), 1);
        assertEq(vault.allowlisted(ALICE), true);

        expectRevertAddress(SpendVault.RecipientNotAllowed.selector, BOB);
        payAs(OPERATOR, BOB, 1 * ONE);
        payAs(OPERATOR, ALICE, 1 * ONE);
        assertEq(token.balanceOf(ALICE), 1 * ONE);

        // Adding twice does not double-count; removing drops the count to 0 (open again).
        vm.prank(OWNER);
        vault.setAllowlist(ALICE, true);
        assertEq(vault.allowlistCount(), 1);
        vm.prank(OWNER);
        vault.setAllowlist(ALICE, false);
        assertEq(vault.allowlistCount(), 0);
        payAs(OPERATOR, BOB, 1 * ONE);
        assertEq(token.balanceOf(BOB), 1 * ONE);
    }

    function testDenylistWinsEvenOverAllowlistAndBlocksOwner() public {
        vm.prank(OWNER);
        vault.setDenylist(CAROL, true);

        expectRevertAddress(SpendVault.RecipientDenied.selector, CAROL);
        payAs(OPERATOR, CAROL, 1 * ONE);
        expectRevertAddress(SpendVault.RecipientDenied.selector, CAROL);
        ownerPayAs(OWNER, CAROL, 1 * ONE);

        vm.prank(OWNER);
        vault.setAllowlist(CAROL, true);
        expectRevertAddress(SpendVault.RecipientDenied.selector, CAROL);
        payAs(OPERATOR, CAROL, 1 * ONE);
        assertEq(token.balanceOf(CAROL), 0);

        vm.prank(OWNER);
        vault.setDenylist(CAROL, false);
        payAs(OPERATOR, CAROL, 1 * ONE);
        assertEq(token.balanceOf(CAROL), 1 * ONE);
    }

    // ------------------------------------------------------ bad inputs ---

    function testBadRecipientAndZeroAmountAreRefused() public {
        expectRevertAddress(SpendVault.BadRecipient.selector, address(0));
        payAs(OPERATOR, address(0), 1 * ONE);
        expectRevertAddress(SpendVault.BadRecipient.selector, address(vault));
        payAs(OPERATOR, address(vault), 1 * ONE);
        expectRevertWith(SpendVault.ZeroAmount.selector);
        payAs(OPERATOR, ALICE, 0);
    }

    // -------------------------------------------------- policy changes ---

    function testOwnerCanChangePolicyOperatorAndOwnership() public {
        vm.prank(OWNER);
        vault.setPolicy(1 * ONE, 2 * ONE, 1 * ONE);
        assertEq(vault.perTransactionMax(), 1 * ONE);
        expectRevertWith(SpendVault.OverPerTransactionCap.selector, 1 * ONE + 1, 1 * ONE);
        payAs(OPERATOR, ALICE, 1 * ONE + 1);

        vm.prank(OWNER);
        vm.expectRevert(abi.encodePacked(SpendVault.BadPolicy.selector));
        vault.setPolicy(0, 2 * ONE, 0);
        vm.prank(OWNER);
        vm.expectRevert(abi.encodePacked(SpendVault.BadPolicy.selector));
        vault.setPolicy(1 * ONE, 0, 0);
        vm.prank(OWNER);
        vm.expectRevert(abi.encodePacked(SpendVault.BadPolicy.selector));
        vault.setPolicy(1 * ONE, 2 * ONE, 1 * ONE + 1);

        // New operator: the old one is refused, the new one pays.
        vm.prank(OWNER);
        vault.setOperator(OTHER_OPERATOR);
        expectRevertWith(SpendVault.NotOperator.selector);
        payAs(OPERATOR, ALICE, 1 * ONE);
        payAs(OTHER_OPERATOR, ALICE, 1 * ONE);
        assertEq(token.balanceOf(ALICE), 1 * ONE);

        // New owner: the old owner loses every owner power.
        vm.prank(OWNER);
        vault.transferOwnership(ALICE);
        assertEq(vault.owner(), ALICE);
        vm.prank(OWNER);
        vm.expectRevert(abi.encodePacked(SpendVault.NotOwner.selector));
        vault.setPaused(true);

        vm.prank(ALICE);
        vault.setPaused(true);
        assertEq(vault.paused(), true);
    }

    // -------------------------------------------------- sweep / failures -

    function testSweepMovesFundsOutsideTheLimitsAndOnlyForOwner() public {
        payAs(OPERATOR, ALICE, 1 * ONE);
        vm.prank(OWNER);
        vault.sweep(ALICE, 99 * ONE);
        assertEq(token.balanceOf(ALICE), 100 * ONE);
        assertEq(token.balanceOf(address(vault)), 0);
        assertEq(vault.spentToday(), 1 * ONE); // sweeping is not spending

        vm.prank(OWNER);
        expectRevertAddressAmount(SpendVault.TransferFailed.selector, ALICE, 1 * ONE);
        vault.sweep(ALICE, 1 * ONE);
    }

    function testTransferFailureRevertsAndLeavesCountersUntouched() public {
        // The mock token returns false instead of reverting when short.
        vm.prank(OWNER);
        vault.sweep(ALICE, 100 * ONE); // vault now has nothing
        assertEq(token.balanceOf(address(vault)), 0);

        expectRevertAddressAmount(SpendVault.TransferFailed.selector, ALICE, 1 * ONE);
        payAs(OPERATOR, ALICE, 1 * ONE);
        assertEq(vault.spentToday(), 0);
        (, uint256 spent) = vault.today();
        assertEq(spent, 0);
    }
}
