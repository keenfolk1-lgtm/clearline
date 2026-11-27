# Clearline Protocol Design Specification (`Reactive Omni Buildathon`)

**Track:** *Every Second Counts* (Low-latency DeFi on Base Sepolia `84532` and Unichain Sepolia `1301`, orchestrated by Reactive Lasna `5318007`)

---

## 1. Overview

When a DeFi vault hits temporary utilization from active borrowing, LP withdrawal requests enter a FIFO queue. Normally LPs wait until they manually poll and claim after liquidity returns, or rely on centralized keeper bots.

**Clearline** eliminates manual queue settlement and off-chain bots with two autonomous Reactive Network Omni loops:
1. **Same-Chain ~1s Auto-Settlement:** When `deposit()` or `repay()` emits `LiquidityRestored` on a vault with `activeQueueCount > 0`, `ClearlineReactor` on Reactive Lasna detects the event in `react()`, dispatches `SYSTEM.requestCallbackV_1_0` back to the chain's `ClearlineCallbackReceiver`, and clears FIFO withdrawals atomically (`settleQueueFromCallback`).
2. **Autonomous Cross-Chain Standby Activation (Base Sepolia <-> Unichain Sepolia):** When `LiquidityRestored` arrives from a chain whose local queue is clear (`activeQueueCount == 0` and `availableLiquidity > 0`) while its registered peer chain has `trackedQueueCount[peerChain] > 0`, `ClearlineReactor` dispatches `receiveCrossChainRebalance` to unlock the peer chain's pre-staged `standbyBuffer` and clear queued tickets immediately.

Every settlement records `originTimestamp`, `settledTimestamp`, `latencySeconds`, and `originTxHash` on-chain for verifiable full-loop latency measurement.

---

## 2. Deployment Order & Official `reactive-lib-omni` Addresses

- **Vendored SDK:** `contracts/lib/reactive-omni/` (`Reactive-Network/reactive-lib-omni`, `master`, Solidity `^0.8.29`).
- **Network Contracts:**
  - Reactive Lasna (`5318007`): `SYSTEM = 0x8888888888888888888888888888888888888888`
  - Base Sepolia (`84532`): Callback Proxy `0x476F44b11F5C942c58f4c8E3d0300E5710743585`
  - Unichain Sepolia (`1301`): Callback Proxy `0x775c9B990ADe401060B78D0e98684eEf8d2466C1`
- **Strict Deploy Sequence** (because `AbstractCallback._CALLBACK_SENDER` is `immutable`):
  1. Deploy `ClearlineReactor` on Reactive Lasna (`5318007`).
  2. Deploy `ClearlineVault` + `ClearlineCallbackReceiver(callbackProxy, reactorAddr)` on Base Sepolia (`84532`) and Unichain Sepolia (`1301`), wiring `vault.setCallbackReceiver(receiverAddr)` and pre-funding proxy via `callbackProxy.depositTo{value}(receiverAddr)`.
  3. On Reactive Lasna, call `registerVault(chainId, vaultAddr, receiverAddr)` for both chains and `setPeerChain(84532, 1301)` / `setPeerChain(1301, 84532)`.

---

## 3. Contract Specifications

### 3.1 `ClearlineCallbackReceiver.sol` (Base Sepolia & Unichain Sepolia)

Thin gas-isolated receiver inheriting `AbstractCallback(IPayable callbackProxy_, address callbackSender_)`:
- Holds **only** optional callback reserve ETH (zero LP funds, preventing non-virtual `AbstractPayer.pay()` from ever touching depositor principal).
- Constructor reverts on `address(0)` for proxy, sender, or vault; stores `address public immutable vault;` and `address public owner;`.
- `receive() external payable override` accepts gas top-ups cleanly; `withdrawGasReserve(uint256 amount)` (`onlyOwner`) and `coverDebt()` exposed.
- Entrypoints guarded by `onlyServiceProvider onlyCallbackSender(reactive_)`:
  - `settleQueue(address reactive_, uint64 originTimestamp, bytes32 originTxHash)` -> forwards to `vault.settleQueueFromCallback(originTimestamp, originTxHash)`
  - `receiveCrossChainRebalance(address reactive_, uint256 sourceChainId, uint256 maxActivate, uint64 originTimestamp, bytes32 originTxHash, uint256 originLogIndex)` -> forwards to `vault.receiveCrossChainRebalanceFromCallback(...)`

### 3.2 `ClearlineVault.sol` (Base Sepolia & Unichain Sepolia)

Standalone custodial vault (zero `AbstractPayer` inheritance, plain `receive()` reverts):
- **Guards:** inline `onlyOwner`, `onlyCallbackReceiver`, `nonReentrant`. `owner` can rotate `setCallbackReceiver(address)` if needed.
- **Constants:**
  - `uint256 public constant MIN_AMOUNT = 0.0001 ether;` (blocks `1 wei` callback-spam DoS while fitting testnet budgets)
  - `uint256 public constant MAX_BATCH_SIZE = 10;`
  - `uint256 private constant PUSH_GAS_STIPEND = 50_000;`
- **O(1) Doubly-Linked FIFO Queue (`WithdrawalTicket`):**
  - `struct WithdrawalTicket { address recipient; uint256 amount; uint8 status; uint256 prevId; uint256 nextId; }` (`0=Pending, 1=Settled, 2=Cancelled`)
  - Cursors: `nextTicketId = 1`, `queueHead`, `queueTail`, `activeQueueCount`.
  - Unlinking on `cancelWithdrawal(ticketId)` runs in O(1); `_processQueue` only traverses live `Pending` nodes.
- **Accounting Invariant:**
  - `address(this).balance >= availableLiquidity + standbyBuffer + totalQueuedAmount + totalClaimable`
  - `borrow(amount)` requires `onlyOwner`, `activeQueueCount == 0`, `amount <= availableLiquidity`, and sends ETH to `msg.sender`.
  - `repay()` requires `msg.value > 0 && msg.value <= totalBorrowed` (`msg.value >= MIN_AMOUNT || msg.value == totalBorrowed`); restores `standbyDeployed` back into `standbyBuffer` first, and adds the remainder to `availableLiquidity`.
- **Cross-Chain Replay Protection & Bounded Activation:**
  - `receiveCrossChainRebalanceFromCallback` deduplicates `keccak256(abi.encode(sourceChainId, originTxHash, originLogIndex))` via `processedRebalances[key]`.
  - Requires `activeQueueCount > 0` and `totalQueuedAmount > availableLiquidity`; activates `min(maxActivate, min(standbyBuffer, totalQueuedAmount - availableLiquidity))` into `availableLiquidity`, increments `standbyDeployed`, and runs `_processQueue()`.
- **Pull Fallback:** Failed `call{value: amount, gas: 50_000}("")` transfers increment `claimable[recipient]` and `totalClaimable`, collectible via `claimDeferred()` without blocking subsequent FIFO tickets.
- **Timestamp Discipline:** Zero `block.number` comparisons; all timing metrics use `uint64(block.timestamp)`.
- **Exact Subscribed Events (`ClearlineVault`):**
  - `WithdrawalQueued(uint256 indexed chainId, uint256 indexed ticketId, address recipient, uint256 amount, uint256 activeQueueCount, uint256 headAmount, uint64 timestamp)` (`opCode = 3`)
  - `TicketCancelled(uint256 indexed chainId, uint256 indexed ticketId, address recipient, uint256 activeQueueCount, uint256 headAmount)` (`opCode = 3`)
  - `LiquidityRestored(uint256 indexed chainId, address indexed actor, uint256 addedAmount, uint256 availableLiquidity, uint256 activeQueueCount, uint256 headAmount, uint64 timestamp)` (`opCode = 3`)
  - `QueueSettled(uint256 indexed chainId, uint256 settledCount, uint256 totalPaid, uint256 availableLiquidity, uint256 activeQueueCount, uint256 nextHeadAmount, uint64 originTimestamp, uint64 settledTimestamp, uint64 latencySeconds, bytes32 originTxHash)` (`opCode = 2`)

### 3.3 `ClearlineReactor.sol` (Reactive Lasna `5318007`)

Inherits `AbstractReactive`:
- Subscribes strictly to the **4 exact `topic0` hashes** per registered vault via `_setSubscriptions(chainId, vault, subscribeBool)` (no `REACTIVE_IGNORE` wildcard on `topic0`).
- Constants: `CALLBACK_GAS_LIMIT = 1_000_000`.
- Tracks per-chain state monotonically (`(log_.blockNumber << 64) | uint64(log_.logIndex) > lastEventOrderKey[chainId]`):
  - `vaultByChain[chainId]`
  - `receiverByChain[chainId]`
  - `peerChain[chainId]`
  - `trackedQueueCount[chainId]`
  - `trackedHeadAmount[chainId]`
  - `trackedLiquidity[chainId]`
- **`react(IReactive.LogRecord calldata log_) external onlySystem`:**
  - Rejects any log where `log_.contractAddress == address(0) || log_.contractAddress != vaultByChain[log_.chainId]`.
  - Updates monotonic order cursor + queue/liquidity tracking on `WithdrawalQueued` (`opCode == 3`), `TicketCancelled` (`opCode == 3`), `LiquidityRestored` (`opCode == 3`), and `QueueSettled` (`opCode == 2`).
  - On `LiquidityRestored`:
    - If `qCount > 0 && avail >= headAmt`: dispatches `settleQueue(address(0), originTs, bytes32(log_.txHash))` back to `receiverByChain[log_.chainId]`.
    - Else if `qCount == 0 && avail > 0`: checks `uint256 peer = peerChain[log_.chainId];` — if `peer != 0 && receiverByChain[peer] != address(0) && trackedQueueCount[peer] > 0`, dispatches `receiveCrossChainRebalance(address(0), log_.chainId, avail, originTs, bytes32(log_.txHash), log_.logIndex)` to `receiverByChain[peer]`.
  - On `TicketCancelled`: if `qCount > 0 && trackedLiquidity[log_.chainId] >= headAmt`, dispatches `settleQueue` so cancelling an oversized front ticket immediately clears newly affordable tickets behind it.
  - On `QueueSettled`: if `settledCount > 0 && qCount > 0 && avail >= nextHeadAmt`, dispatches continuation `settleQueue` safely (guaranteed termination because `settledCount > 0` shrinks the queue each hop).
- Exposes `coverDebt() external`.
