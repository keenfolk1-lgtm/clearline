// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title ClearlineVault
/// @notice Non-custodial ETH liquidity vault with an O(1) doubly-linked FIFO withdrawal queue
/// settled automatically via Reactive Network callbacks from an isolated ClearlineCallbackReceiver.
contract ClearlineVault {
    uint256 public constant MIN_AMOUNT = 0.0001 ether;
    uint256 public constant MAX_BATCH_SIZE = 10;
    uint256 private constant PUSH_GAS_STIPEND = 50_000;

    uint8 private constant STATUS_PENDING = 0;
    uint8 private constant STATUS_SETTLED = 1;
    uint8 private constant STATUS_CANCELLED = 2;

    struct WithdrawalTicket {
        address recipient;
        uint256 amount;
        uint8 status;
        uint256 prevId;
        uint256 nextId;
    }

    address public owner;
    address public callbackReceiver;
    uint256 private _locked = 1;

    uint256 public availableLiquidity;
    uint256 public totalBorrowed;
    uint256 public standbyBuffer;
    uint256 public standbyDeployed;
    uint256 public totalQueuedAmount;
    uint256 public totalClaimable;

    uint256 public nextTicketId = 1;
    uint256 public queueHead;
    uint256 public queueTail;
    uint256 public activeQueueCount;

    bytes32 public lastCallbackOriginTx;
    uint64 public lastLatencySeconds;

    mapping(address => uint256) public balances;
    mapping(address => uint256) public claimable;
    mapping(uint256 => WithdrawalTicket) public tickets;
    mapping(bytes32 => bool) public processedRebalances;

    error ZeroAddress();
    error InvalidAmount();
    error Unauthorized();
    error Reentrancy();
    error QueueActive();
    error TransferFailed();
    error TicketNotPending();
    error AlreadyProcessed();

    event CallbackReceiverUpdated(address indexed oldReceiver, address indexed newReceiver);
    event StandbyFunded(address indexed funder, uint256 amount, uint256 standbyBuffer);
    event LiquidityUtilized(uint256 indexed chainId, address indexed borrower, uint256 amount, uint256 availableLiquidity);
    event InstantWithdrawal(address indexed recipient, uint256 amount, uint64 timestamp);
    event TicketSettled(uint256 indexed ticketId, address indexed recipient, uint256 amount);
    event SettlementDeferred(uint256 indexed ticketId, address indexed recipient, uint256 amount);
    event DeferredClaimed(address indexed recipient, uint256 amount);
    event CrossChainLiquidityActivated(
        uint256 indexed chainId,
        uint256 indexed sourceChainId,
        uint256 activatedAmount,
        uint256 availableLiquidity,
        uint64 originTimestamp,
        uint64 settledTimestamp,
        bytes32 originTxHash
    );

    // Events monitored by ClearlineReactor (indexed parameter count matches opCode = 1 + indexed)
    event WithdrawalQueued(
        uint256 indexed chainId,
        uint256 indexed ticketId,
        address recipient,
        uint256 amount,
        uint256 activeQueueCount,
        uint256 headAmount,
        uint64 timestamp
    );

    event TicketCancelled(
        uint256 indexed chainId,
        uint256 indexed ticketId,
        address recipient,
        uint256 activeQueueCount,
        uint256 headAmount
    );

    event LiquidityRestored(
        uint256 indexed chainId,
        address indexed actor,
        uint256 addedAmount,
        uint256 availableLiquidity,
        uint256 activeQueueCount,
        uint256 headAmount,
        uint64 timestamp
    );

    event QueueSettled(
        uint256 indexed chainId,
        uint256 settledCount,
        uint256 totalPaid,
        uint256 availableLiquidity,
        uint256 activeQueueCount,
        uint256 nextHeadAmount,
        uint64 originTimestamp,
        uint64 settledTimestamp,
        uint64 latencySeconds,
        bytes32 originTxHash
    );

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier onlyCallbackReceiver() {
        if (msg.sender != callbackReceiver) revert Unauthorized();
        _;
    }

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor() {
        owner = msg.sender;
    }

    /// @notice Reject stray native transfers so ETH cannot enter outside accounted methods.
    receive() external payable {
        revert InvalidAmount();
    }

    /// @notice Sets or rotates the isolated ClearlineCallbackReceiver authorized to trigger settlements.
    function setCallbackReceiver(address receiver_) external onlyOwner {
        if (receiver_ == address(0)) revert ZeroAddress();
        address old = callbackReceiver;
        callbackReceiver = receiver_;
        emit CallbackReceiverUpdated(old, receiver_);
    }

    /// @notice Deposits ETH into the liquidity vault and notifies Reactive Network if a queue exists or liquidity is restored.
    function deposit() external payable nonReentrant {
        if (msg.value < MIN_AMOUNT) revert InvalidAmount();
        balances[msg.sender] += msg.value;
        availableLiquidity += msg.value;
        emit LiquidityRestored(
            block.chainid,
            msg.sender,
            msg.value,
            availableLiquidity,
            activeQueueCount,
            _headAmount(),
            uint64(block.timestamp)
        );
    }

    /// @notice Withdraws standby capital back to owner when idle (unused standbyBuffer).
    function withdrawStandbyBuffer(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0 || amount > standbyBuffer) revert InvalidAmount();
        standbyBuffer -= amount;
        (bool ok,) = payable(owner).call{ value: amount }(new bytes(0));
        if (!ok) revert TransferFailed();
    }

    /// @notice Pre-stages ETH as instant cross-chain standby liquidity to absorb remote shortages.
    function fundStandbyBuffer() external payable onlyOwner nonReentrant {
        if (msg.value < MIN_AMOUNT) revert InvalidAmount();
        standbyBuffer += msg.value;
        emit StandbyFunded(msg.sender, msg.value, standbyBuffer);
    }

    /// @notice Allocates idle vault liquidity to strategy/borrower while no withdrawal queue is active.
    function borrow(uint256 amount) external onlyOwner nonReentrant {
        if (activeQueueCount > 0) revert QueueActive();
        if (amount == 0 || amount > availableLiquidity) revert InvalidAmount();
        availableLiquidity -= amount;
        totalBorrowed += amount;
        (bool ok,) = payable(msg.sender).call{ value: amount }(new bytes(0));
        if (!ok) revert TransferFailed();
        emit LiquidityUtilized(block.chainid, msg.sender, amount, availableLiquidity);
    }

    /// @notice Repays borrowed ETH, replenishing deployed standbyBuffer before crediting availableLiquidity.
    function repay() external payable nonReentrant {
        if (msg.value == 0 || msg.value > totalBorrowed) revert InvalidAmount();
        if (msg.value < MIN_AMOUNT && msg.value != totalBorrowed) revert InvalidAmount();

        totalBorrowed -= msg.value;

        uint256 toStandby = msg.value < standbyDeployed ? msg.value : standbyDeployed;
        if (toStandby > 0) {
            standbyDeployed -= toStandby;
            standbyBuffer += toStandby;
        }
        uint256 toAvailable = msg.value - toStandby;
        availableLiquidity += toAvailable;

        emit LiquidityRestored(
            block.chainid,
            msg.sender,
            toAvailable,
            availableLiquidity,
            activeQueueCount,
            _headAmount(),
            uint64(block.timestamp)
        );
    }

    /// @notice Withdraws immediately when queue is empty and liquid, otherwise appends to FIFO queue.
    function requestWithdrawal(uint256 amount) external nonReentrant returns (uint256 ticketId) {
        if (amount < MIN_AMOUNT || balances[msg.sender] < amount) revert InvalidAmount();
        balances[msg.sender] -= amount;

        if (activeQueueCount == 0 && availableLiquidity >= amount) {
            availableLiquidity -= amount;
            _pushOrDefer(0, msg.sender, amount);
            emit InstantWithdrawal(msg.sender, amount, uint64(block.timestamp));
            return 0;
        }

        ticketId = nextTicketId++;
        WithdrawalTicket storage t = tickets[ticketId];
        t.recipient = msg.sender;
        t.amount = amount;
        t.status = STATUS_PENDING;
        t.prevId = queueTail;

        if (queueTail == 0) {
            queueHead = ticketId;
            queueTail = ticketId;
        } else {
            tickets[queueTail].nextId = ticketId;
            queueTail = ticketId;
        }

        totalQueuedAmount += amount;
        activeQueueCount += 1;

        emit WithdrawalQueued(
            block.chainid,
            ticketId,
            msg.sender,
            amount,
            activeQueueCount,
            _headAmount(),
            uint64(block.timestamp)
        );
    }

    /// @notice Cancels a pending withdrawal ticket in O(1), restoring principal to the user's vault balance.
    function cancelWithdrawal(uint256 ticketId) external nonReentrant {
        WithdrawalTicket storage t = tickets[ticketId];
        if (t.status != STATUS_PENDING) revert TicketNotPending();
        if (msg.sender != t.recipient) revert Unauthorized();

        t.status = STATUS_CANCELLED;
        _unlinkTicket(ticketId, t);

        balances[t.recipient] += t.amount;
        totalQueuedAmount -= t.amount;
        activeQueueCount -= 1;

        emit TicketCancelled(block.chainid, ticketId, t.recipient, activeQueueCount, _headAmount());
    }

    /// @notice Collects ETH from tickets whose bounded callback push transfer failed.
    function claimDeferred() external nonReentrant {
        uint256 amount = claimable[msg.sender];
        if (amount == 0) revert InvalidAmount();
        claimable[msg.sender] = 0;
        totalClaimable -= amount;
        (bool ok,) = payable(msg.sender).call{ value: amount }(new bytes(0));
        if (!ok) revert TransferFailed();
        emit DeferredClaimed(msg.sender, amount);
    }

    /// @notice Called exclusively by ClearlineCallbackReceiver after same-chain LiquidityRestored or TicketCancelled.
    function settleQueueFromCallback(uint64 originTimestamp, bytes32 originTxHash)
        external
        onlyCallbackReceiver
        nonReentrant
    {
        _settleAndEmit(originTimestamp, originTxHash);
    }

    /// @notice Called exclusively by ClearlineCallbackReceiver when peer chain liquidity triggers cross-chain rebalance.
    function receiveCrossChainRebalanceFromCallback(
        uint256 sourceChainId,
        uint256 maxActivate,
        uint64 originTimestamp,
        bytes32 originTxHash,
        uint256 originLogIndex
    ) external onlyCallbackReceiver nonReentrant {
        if (sourceChainId == 0 || sourceChainId == block.chainid) revert InvalidAmount();
        bytes32 eventKey = keccak256(abi.encode(sourceChainId, originTxHash, originLogIndex));
        if (processedRebalances[eventKey]) revert AlreadyProcessed();
        processedRebalances[eventKey] = true;

        uint256 activated;
        if (activeQueueCount > 0 && totalQueuedAmount > availableLiquidity && standbyBuffer > 0) {
            uint256 shortfall = totalQueuedAmount - availableLiquidity;
            uint256 cap = maxActivate < shortfall ? maxActivate : shortfall;
            activated = cap < standbyBuffer ? cap : standbyBuffer;
            if (activated > 0) {
                standbyBuffer -= activated;
                standbyDeployed += activated;
                availableLiquidity += activated;
            }
        }

        emit CrossChainLiquidityActivated(
            block.chainid,
            sourceChainId,
            activated,
            availableLiquidity,
            originTimestamp,
            uint64(block.timestamp),
            originTxHash
        );

        _settleAndEmit(originTimestamp, originTxHash);
    }

    /// @notice Returns key vault accounting & latency metrics for dashboards.
    function getVaultSnapshot()
        external
        view
        returns (
            uint256 queueHead_,
            uint256 queueTail_,
            uint256 activeQueueCount_,
            uint256 headAmount_,
            uint256 availableLiquidity_,
            uint256 totalBorrowed_,
            uint256 standbyBuffer_,
            uint256 standbyDeployed_,
            uint256 totalQueuedAmount_,
            uint256 totalClaimable_,
            uint64 lastLatencySeconds_,
            bytes32 lastCallbackOriginTx_
        )
    {
        return (
            queueHead,
            queueTail,
            activeQueueCount,
            _headAmount(),
            availableLiquidity,
            totalBorrowed,
            standbyBuffer,
            standbyDeployed,
            totalQueuedAmount,
            totalClaimable,
            lastLatencySeconds,
            lastCallbackOriginTx
        );
    }

    function _settleAndEmit(uint64 originTimestamp, bytes32 originTxHash) internal {
        uint256 settledCount;
        uint256 totalPaid;

        while (settledCount < MAX_BATCH_SIZE && queueHead != 0) {
            uint256 id = queueHead;
            WithdrawalTicket storage t = tickets[id];
            if (availableLiquidity < t.amount) {
                break;
            }

            t.status = STATUS_SETTLED;
            _unlinkTicket(id, t);

            totalQueuedAmount -= t.amount;
            availableLiquidity -= t.amount;
            activeQueueCount -= 1;
            settledCount += 1;
            totalPaid += t.amount;

            _pushOrDefer(id, t.recipient, t.amount);
        }

        uint64 settledTs = uint64(block.timestamp);
        uint64 latency = settledTs >= originTimestamp ? settledTs - originTimestamp : 0;
        lastCallbackOriginTx = originTxHash;
        lastLatencySeconds = latency;

        emit QueueSettled(
            block.chainid,
            settledCount,
            totalPaid,
            availableLiquidity,
            activeQueueCount,
            _headAmount(),
            originTimestamp,
            settledTs,
            latency,
            originTxHash
        );
    }

    function _unlinkTicket(uint256 ticketId, WithdrawalTicket storage t) internal {
        uint256 prev = t.prevId;
        uint256 next = t.nextId;

        if (prev != 0) {
            tickets[prev].nextId = next;
        } else if (queueHead == ticketId) {
            queueHead = next;
        }

        if (next != 0) {
            tickets[next].prevId = prev;
        } else if (queueTail == ticketId) {
            queueTail = prev;
        }

        t.prevId = 0;
        t.nextId = 0;
    }

    function _pushOrDefer(uint256 ticketId, address recipient, uint256 amount) internal {
        bool success;
        assembly {
            success := call(PUSH_GAS_STIPEND, recipient, amount, 0, 0, 0, 0)
        }
        if (success) {
            if (ticketId != 0) {
                emit TicketSettled(ticketId, recipient, amount);
            }
        } else {
            claimable[recipient] += amount;
            totalClaimable += amount;
            emit SettlementDeferred(ticketId, recipient, amount);
        }
    }

    function _headAmount() internal view returns (uint256) {
        return queueHead == 0 ? 0 : tickets[queueHead].amount;
    }
}
