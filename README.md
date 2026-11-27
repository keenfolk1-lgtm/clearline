# Clearline

Zero-keeper FIFO withdrawal queue auto-settler and autonomous cross-chain liquidity activator built on Reactive Omni v2.

- Live telemetry dashboard: https://keenfolk1-lgtm.github.io/clearline/
- Demo video: https://keenfolk1-lgtm.github.io/clearline/demo/clearline-demo.mp4
- Repository: https://github.com/keenfolk1-lgtm/clearline

## Problem

When a lending vault reaches 100% utilization, depositor withdrawals queue up. Liquidity returns when a borrower repays or fresh deposits arrive on another chain, yet queued depositors stay stuck waiting for an off-chain keeper script or manual transaction to pop the queue. Every delayed block strands user capital and creates priority gas races around stale queue entries.

Clearline removes manual keepers. The moment `ClearlineVault` restores liquidity or detects surplus on a peer rollup, `ClearlineReactor` on Reactive Lasna dispatches an authenticated callback through an isolated `ClearlineCallbackReceiver` to clear the O(1) FIFO withdrawal queue on-chain.

## Architecture

```mermaid
flowchart LR
    U[Depositor / Borrower] -->|repay / deposit| BV[ClearlineVault\nBase Sepolia 84532\nUnichain Sepolia 1301]
    BV -->|LiquidityRestored / TicketCancelled\nWithdrawalQueued / QueueSettled| SYS[Reactive System Contract\n0x8888...8888]
    SYS -->|react LogRecord| CR[ClearlineReactor\nReactive Lasna 5318007]
    CR -->|requestCallbackV_1_0| CP[Callback Proxy\nBase 0x476F...3585\nUnichain 0x775c...66C1]
    CP -->|onlyServiceProvider\nonlyCallbackSender| RCV[ClearlineCallbackReceiver\nIsolated Gas Reserve]
    RCV -->|settleQueueFromCallback\nreceiveCrossChainRebalanceFromCallback| BV
```

### Design Decisions

- **Principal and gas isolation:** `AbstractPayer.pay()` is non-virtual in `reactive-lib-omni`. Merging callback billing into the vault would let callback fee collection touch LP ETH. Clearline splits callback authentication and fee reserves into `ClearlineCallbackReceiver`, while `ClearlineVault` rejects stray native transfers and only accepts settlements from that receiver.
- **Exact topic subscriptions and log ordering:** `ClearlineReactor` subscribes strictly to four `topic0` hashes per registered vault (`WithdrawalQueued`, `TicketCancelled`, `LiquidityRestored`, `QueueSettled`) instead of wildcarding `REACTIVE_IGNORE`, and gates tracked vault snapshots against out-of-order logs via `(blockNumber << 64) | logIndex`.
- **O(1) doubly-linked FIFO queue with cancellation and pull deferral:** Pending tickets store `prevId`/`nextId` links so `cancelWithdrawal` unlinks mid-queue or head entries in constant time without array compaction. Payouts use a bounded `50_000` gas stipend per recipient (`MAX_BATCH_SIZE = 10` per callback), deferring reverting recipients to a pull `claimable` balance instead of stalling the entire queue, and automatically requesting a follow-up batch on `QueueSettled` whenever `settledCount > 0` and funded pending tickets remain.
- **Autonomous cross-chain standby buffer conservation:** When surplus arrives on a registered chain whose local queue is empty (`activeQueueCount == 0`) while its linked peer has a pending queue (`trackedQueueCount[peer] > 0`), `ClearlineReactor` dispatches `receiveCrossChainRebalance`, and `ClearlineVault` unlocks `standbyBuffer` after deduplicating `(sourceChainId, originTxHash, originLogIndex)`. Subsequent `repay()` calls refill `standbyDeployed` back into `standbyBuffer` before crediting `availableLiquidity`.

## Deployed Contracts

| Network | Chain ID | Contract | Address |
|---|---:|---|---|
| Reactive Lasna | `5318007` | `ClearlineReactor` | [`0x7a1cf61bF3b7173e7f59Ba4bd1F2086C9931B3c3`](https://lasna.reactscan.net/address/0x7a1cf61bF3b7173e7f59Ba4bd1F2086C9931B3c3) |
| Base Sepolia | `84532` | `ClearlineVault` | [`0x7a1cf61bF3b7173e7f59Ba4bd1F2086C9931B3c3`](https://sepolia.basescan.org/address/0x7a1cf61bF3b7173e7f59Ba4bd1F2086C9931B3c3) |
| Base Sepolia | `84532` | `ClearlineCallbackReceiver` | [`0xa32E6a62F8c39bEceeCE0A65Fc7CB4EFc004E715`](https://sepolia.basescan.org/address/0xa32E6a62F8c39bEceeCE0A65Fc7CB4EFc004E715) |
| Unichain Sepolia | `1301` | `ClearlineVault` | [`0x7a1cf61bF3b7173e7f59Ba4bd1F2086C9931B3c3`](https://sepolia.uniscan.xyz/address/0x7a1cf61bF3b7173e7f59Ba4bd1F2086C9931B3c3) |
| Unichain Sepolia | `1301` | `ClearlineCallbackReceiver` | [`0xa32E6a62F8c39bEceeCE0A65Fc7CB4EFc004E715`](https://sepolia.uniscan.xyz/address/0xa32E6a62F8c39bEceeCE0A65Fc7CB4EFc004E715) |

Shared system contracts used:
- Reactive Omni System (`5318007`): `0x8888888888888888888888888888888888888888`
- Base Sepolia Callback Proxy (`84532`): `0x476F44b11F5C942c58f4c8E3d0300E5710743585`
- Unichain Sepolia Callback Proxy (`1301`): `0x775c9B990ADe401060B78D0e98684eEf8d2466C1`

## Measured Live Latency Runs

Every row below records real testnet transactions from the deployed vaults, reactive evaluation on Lasna, and callback execution back on Base Sepolia. `On-Chain Delta` is `settledTimestamp - originTimestamp` emitted inside `QueueSettled`.

| Run | Route | Amount | Origin Tx (`T0`) | Lasna React (`T1`) | Callback Tx (`T2`) | On-Chain Delta | Wall-Clock |
|---|---|---:|---|---|---|---:|---:|
| Same-Chain #1 | Base `84532` -> Base `84532` | `0.0004 ETH` | [`0x8444...fc9d`](https://sepolia.basescan.org/tx/0x84443da9cc8b91766af36b5358bc6e5c069944fe47b6afea36df795146b2fc9d) | [`0x08f8...c48b`](https://lasna.reactscan.net/tx/0x08f82b2fad5544e5a9e3ec97aeacbeee3412daaade1ed15bc6fb7fb5fcffc48b) | [`0x46d1...508e`](https://sepolia.basescan.org/tx/0x46d1f4f315b49429cd0a727df4645583c56edb222244877a0c5ca4f38387508e) | `1s` | `6042 ms` |
| Same-Chain #2 | Base `84532` -> Base `84532` | `0.0004 ETH` | [`0x8afe...3e6a`](https://sepolia.basescan.org/tx/0x8afe4bb65260e4805d85d156760437b562f81c91ecabad48ffac63f6613f3e6a) | [`0x26bd...b0ef`](https://lasna.reactscan.net/tx/0x26bddbcd44b98cafe78c83cd32803a901c01833d3f745a29fcb9a61ad1a8b0ef) | [`0x55b3...5f48`](https://sepolia.basescan.org/tx/0x55b399b85bfc30cf347e1849687e2109c692496837b65ab83d65060b958c5f48) | `1s` | `3390 ms` |
| Same-Chain #3 | Base `84532` -> Base `84532` | `0.0004 ETH` | [`0xcd8f...a6f1`](https://sepolia.basescan.org/tx/0xcd8f12ef9e1995fb08fdd291dc76b90f644719819dcfe844db21352c2ae8a6f1) | [`0xe5ca...9282`](https://lasna.reactscan.org/tx/0xe5cab51ff6321a1339bc02c2fb91313c1bfab1ea309d2c157e42f2ea00269282) | [`0x7979...e3cd`](https://sepolia.basescan.org/tx/0x797907496cf26e45c32e0b35babee8efe1e6e0455168f1c12623b2c87c28e3cd) | `1s` | `3381 ms` |
| Cross-Chain Standby | Unichain `1301` -> Base `84532` | `0.0003 ETH` | [`0xf715...bd864`](https://sepolia.uniscan.xyz/tx/0xf7154e251a2fb7e1e8424dc958b6cdb5023ea6922f69ea5d40a71b9cd27bd864) | [`0x6b19...2824`](https://lasna.reactscan.net/tx/0x6b195b3fcdee083b7c439fe4a3b626cb61b53881af0f6c213d48b7dc476d2824) | [`0xe83d...3cdc`](https://sepolia.basescan.org/tx/0xe83df2668f06c8cefdb49ceec2ca2b921d8d0bcaa7ad958a045a1e3568323cdc) | `1s` | `7039 ms` |

After the cross-chain run activated `0.0003 ETH` from Base Sepolia `standbyBuffer`, `repay()` (`0x917ba6fd77c44aecdc63de87ec9111704f2298fc06b6790db16519851e2a4d26`) automatically refilled `standbyBuffer` to `0.0015 ETH` (`standbyDeployed = 0`).

## Local Verification

```bash
npm install
npx hardhat test
```

The Hardhat suite runs 6 integration tests against a local canonical `0x8888...8888` Reactive Omni mock covering immediate and queued withdrawals, same-chain settlement callbacks, cross-chain standby activation with replay rejection, O(1) cancellations with >10 ticket multi-batch continuation, pull-deferred reverting recipients, and gas-reserve solvency isolation.
