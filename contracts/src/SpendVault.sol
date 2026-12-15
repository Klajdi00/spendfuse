// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title SpendVault
/// @notice On-chain spending limits for an AI agent's money. The tokens sit
/// in this contract, not in a hot wallet. The guard's `operator` key can pay
/// only inside every rule below; the chain says no even if the guard process
/// is compromised, buggy or bypassed. The `owner` (a person, treasury or
/// multisig) sets the policy, pauses everything, moves funds out, and is the
/// only one who can pay above the approval line (still inside the hard caps).
///
/// Rules enforced by `_spend`, in order:
/// 1. not paused (on-chain kill switch);
/// 2. recipient not zero, not this vault;
/// 3. amount above zero;
/// 4. recipient not on the deny list;
/// 5. if the allowlist is not empty, recipient on it;
/// 6. amount <= perTransactionMax (hard cap, owner included);
/// 7. spent today (UTC day) + amount <= dailyMax (hard cap, owner included);
/// 8. operator only: amount <= approvalAbove.
contract SpendVault {
    address public immutable asset;
    address public owner;
    address public operator;

    bool public paused;
    uint256 public perTransactionMax;
    uint256 public dailyMax;
    uint256 public approvalAbove;
    uint256 public allowlistCount;
    mapping(address => bool) public allowlisted;
    mapping(address => bool) public denylisted;

    /// @notice The UTC day (unix time / 86400) of the last payment and the total spent that day.
    uint256 public currentDay;
    uint256 public spentToday;

    event Paid(
        address indexed to,
        uint256 amount,
        uint256 indexed day,
        bool byOwner,
        bytes32 indexed ref
    );
    event PolicyUpdated(uint256 perTransactionMax, uint256 dailyMax, uint256 approvalAbove);
    event OperatorUpdated(address indexed operator);
    event PausedSet(bool paused, address indexed by);
    event AllowlistSet(address indexed account, bool allowed);
    event DenylistSet(address indexed account, bool denied);
    event OwnerUpdated(address indexed owner);
    event Swept(address indexed to, uint256 amount);

    error NotOwner();
    error NotOperator();
    error ZeroAddress();
    error ZeroAmount();
    error BadPolicy();
    error BadRecipient(address to);
    error VaultPaused();
    error RecipientDenied(address to);
    error RecipientNotAllowed(address to);
    error OverPerTransactionCap(uint256 amount, uint256 cap);
    error OverDailyCap(uint256 spentToday, uint256 amount, uint256 cap);
    error ApprovalRequired(uint256 amount, uint256 approvalAbove);
    error TransferFailed(address to, uint256 amount);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    constructor(
        address asset_,
        address owner_,
        address operator_,
        uint256 perTransactionMax_,
        uint256 dailyMax_,
        uint256 approvalAbove_
    ) {
        if (asset_ == address(0) || owner_ == address(0) || operator_ == address(0)) {
            revert ZeroAddress();
        }
        if (perTransactionMax_ == 0 || dailyMax_ == 0 || approvalAbove_ > perTransactionMax_) {
            revert BadPolicy();
        }
        asset = asset_;
        owner = owner_;
        operator = operator_;
        perTransactionMax = perTransactionMax_;
        dailyMax = dailyMax_;
        approvalAbove = approvalAbove_;
        emit PolicyUpdated(perTransactionMax_, dailyMax_, approvalAbove_);
        emit OwnerUpdated(owner_);
        emit OperatorUpdated(operator_);
    }

    // ------------------------------------------------------------ spending --

    /// @notice The guard's operator key pays within every on-chain rule.
    ///         Above `approvalAbove` the contract refuses: a person must approve.
    /// @param ref Free 32-byte tag: the guard stores keccak256(request id) to match the ledger.
    function pay(address to, uint256 amount, bytes32 ref) external onlyOperator {
        _spend(to, amount, false, ref);
    }

    /// @notice The owner pays (the human "Approve and pay"): still bound by pause,
    ///         both lists, the per-payment cap and the daily cap; may be above `approvalAbove`.
    function ownerPay(address to, uint256 amount, bytes32 ref) external onlyOwner {
        _spend(to, amount, true, ref);
    }

    function _spend(address to, uint256 amount, bool byOwner, bytes32 ref) private {
        if (paused) revert VaultPaused();
        if (to == address(0) || to == address(this)) revert BadRecipient(to);
        if (amount == 0) revert ZeroAmount();
        if (denylisted[to]) revert RecipientDenied(to);
        if (allowlistCount > 0 && !allowlisted[to]) revert RecipientNotAllowed(to);
        if (amount > perTransactionMax) revert OverPerTransactionCap(amount, perTransactionMax);
        uint256 day = block.timestamp / 86400;
        uint256 spent = currentDay == day ? spentToday : 0;
        if (spent + amount > dailyMax) revert OverDailyCap(spent, amount, dailyMax);
        if (!byOwner && amount > approvalAbove) revert ApprovalRequired(amount, approvalAbove);

        // Effects before the transfer: even a re-entering token cannot overspend.
        currentDay = day;
        spentToday = spent + amount;
        emit Paid(to, amount, day, byOwner, ref);
        bool ok = IERC20(asset).transfer(to, amount);
        if (!ok) revert TransferFailed(to, amount);
    }

    /// @notice Today's (UTC) on-chain spending: the day number and the amount spent so far
    ///         (0 on a new day). Lets the off-chain guard compare its ledger with the chain.
    function today() external view returns (uint256 day, uint256 spent) {
        day = block.timestamp / 86400;
        spent = currentDay == day ? spentToday : 0;
    }

    // ------------------------------------------------------- owner: policy --

    function setPolicy(
        uint256 perTransactionMax_,
        uint256 dailyMax_,
        uint256 approvalAbove_
    ) external onlyOwner {
        if (perTransactionMax_ == 0 || dailyMax_ == 0 || approvalAbove_ > perTransactionMax_) {
            revert BadPolicy();
        }
        perTransactionMax = perTransactionMax_;
        dailyMax = dailyMax_;
        approvalAbove = approvalAbove_;
        emit PolicyUpdated(perTransactionMax_, dailyMax_, approvalAbove_);
    }

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorUpdated(operator_);
    }

    /// @notice The on-chain kill switch. While paused, neither the operator nor the owner can pay.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_, msg.sender);
    }

    function setAllowlist(address account, bool allowed) external onlyOwner {
        if (account == address(0)) revert ZeroAddress();
        if (allowed && !allowlisted[account]) {
            allowlisted[account] = true;
            allowlistCount += 1;
        } else if (!allowed && allowlisted[account]) {
            allowlisted[account] = false;
            allowlistCount -= 1;
        }
        emit AllowlistSet(account, allowed);
    }

    function setDenylist(address account, bool denied) external onlyOwner {
        if (account == address(0)) revert ZeroAddress();
        denylisted[account] = denied;
        emit DenylistSet(account, denied);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        owner = newOwner;
        emit OwnerUpdated(newOwner);
    }

    /// @notice Owner rescue or migration: moves tokens out, outside the limits.
    ///         Never callable by the operator (the agent's guard key).
    function sweep(address to, uint256 amount) external onlyOwner {
        if (to == address(0) || to == address(this)) revert BadRecipient(to);
        if (amount == 0) revert ZeroAmount();
        bool ok = IERC20(asset).transfer(to, amount);
        if (!ok) revert TransferFailed(to, amount);
        emit Swept(to, amount);
    }
}
