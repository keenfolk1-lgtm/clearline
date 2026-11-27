# Consolidated Pre-Code EGM Review Report (`Clearline`)

Compiled from three independent EGM Goldfish audits: `egm-zoom-out`, `egm-implementation-readiness`, and `egm-design`.

---

## Blockers Resolved Before Coding

1. **Non-Virtual `AbstractPayer.pay()` Principal Collision (`egm-design`, `egm-zoom-out`, `egm-implementation-readiness`):**
   - `AbstractPayer.pay()` is not `virtual` and pulls from `address(this).balance`, creating risk of consuming LP deposits or causing dynamic `gasReserve` underflow.
   - **Resolution:** Split destination custody into two contracts: `ClearlineCallbackReceiver is AbstractCallback` (holds callback gas only and forwards authenticated calls) and `ClearlineVault` (holds LP/standby/queued/claimable ETH, rejects stray `receive()`, accepts callbacks solely from rotatable `callbackReceiver`).
2. **Manual Cross-Chain Trigger & Standby Conservation (`egm-zoom-out`, `egm-design`):**
   - `signalCrossChainSurplus` required manual `onlyOwner` invocation without locking origin liquidity and dumped `standbyBuffer` even if `activeQueueCount == 0`, breaking `repay()` accounting.
   - **Resolution:** Replaced manual signaling with autonomous cross-chain equilibrium: `ClearlineReactor` links paired chains (`peerChain`), dispatches `receiveCrossChainRebalance` automatically when `LiquidityRestored` arrives from a surplus chain (`qCount == 0 && avail > 0`) while its peer has `trackedQueueCount[peer] > 0`, unlocks only `min(standbyBuffer, totalQueuedAmount - availableLiquidity)` on destination, tracks `standbyDeployed` so `repay()` replenishes `standbyBuffer` first, and deduplicates `(sourceChainId, originTxHash, originLogIndex)` against replay.
3. **FIFO Queue DoS & `maxBatch` Stranding (`egm-zoom-out`, `egm-design`, `egm-implementation-readiness`):**
   - Cursor scanning skipped cancelled tickets blindly, risking OOG or halting at 10 items. Also dropped YAGNI `expiresAt` / `maxWaitSeconds` complexity (`cancelWithdrawal` covers user exit).
   - **Resolution:** Implemented O(1) doubly-linked FIFO queue (`prevId`/`nextId`) with minimum deposit/withdrawal thresholds (`0.0001 ether`), `50_000` gas push stipend with pull fallback, `borrow()` requiring `activeQueueCount == 0` with actual ETH transfer, and strict continuation in `ClearlineReactor` on `QueueSettled` only when `settledCount > 0 && activeQueueCount > 0 && availableLiquidity >= nextHeadAmount`.
4. **Wildcard Subscriptions, Out-of-Order Logs, `IReactive.LogRecord`, & Circular Deploy (`egm-zoom-out`, `egm-design`, `egm-implementation-readiness`):**
   - Subscribing `topic0 = REACTIVE_IGNORE` wasted `lREACT` gas on noisy events; missing `opCode` / `indexed` / `gasLimit` specs and stale `trackedQueueCount` OR-latch could fire empty callbacks.
   - **Resolution:** Locked exact `LogRecord` camelCase fields from vendored `contracts/lib/reactive-omni/interfaces/IReactive.sol`, subscribed explicitly to 4 exact `topic0` hashes per registered vault, enforced monotonic `(blockNumber, logIndex)` log ordering, removed unused storage duplicates, set `gasLimit = 1_000_000`, and enforced deploy order: `ClearlineReactor` -> `ClearlineCallbackReceiver` + `ClearlineVault` -> `registerVault` + `setPeerChain`.
