const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const SYSTEM_ADDR = "0x8888888888888888888888888888888888888888";
const BASE_CHAIN_ID = 84532n;
const UNICHAIN_CHAIN_ID = 1301n;

async function deploySystemAtCanonicalAddress() {
  const Mock = await ethers.getContractFactory("MockSystemAndProxy");
  const tmp = await Mock.deploy();
  await tmp.waitForDeployment();
  const runtimeCode = await ethers.provider.getCode(await tmp.getAddress());
  await network.provider.send("hardhat_setCode", [SYSTEM_ADDR, runtimeCode]);
  return ethers.getContractAt("MockSystemAndProxy", SYSTEM_ADDR);
}

function buildLogRecord(receipt, vaultIface, eventName, chainId, txNonce = 1) {
  for (const log of receipt.logs) {
    try {
      const parsed = vaultIface.parseLog(log);
      if (parsed && parsed.name === eventName) {
        const topics = log.topics;
        return {
          chainId,
          contractAddress: log.address,
          topic0: BigInt(topics[0]),
          topic1: topics[1] ? BigInt(topics[1]) : 0n,
          topic2: topics[2] ? BigInt(topics[2]) : 0n,
          topic3: topics[3] ? BigInt(topics[3]) : 0n,
          data: log.data,
          blockNumber: BigInt(receipt.blockNumber),
          opCode: BigInt(topics.length),
          blockHash: BigInt(ethers.keccak256(ethers.toUtf8Bytes(`blk-${receipt.blockNumber}`))),
          txHash: BigInt(ethers.keccak256(ethers.toUtf8Bytes(`${receipt.hash}-${txNonce}`))),
          logIndex: BigInt(log.index),
        };
      }
    } catch (err) {
      if (!err.message.includes("no matching fragment")) {
        throw err;
      }
    }
  }
  throw new Error(`Event ${eventName} not found in receipt`);
}

describe("Clearline Protocol (Reactive Omni)", function () {
  let owner, alice, bob, attacker;
  let sysProxy, reactor;
  let baseVault, baseReceiver, unichainVault, unichainReceiver;
  let snapshotId;

  beforeEach(async function () {
    if (snapshotId) {
      await network.provider.send("evm_revert", [snapshotId]);
    }
    snapshotId = await network.provider.send("evm_snapshot");
    [owner, alice, bob, attacker] = await ethers.getSigners();
    sysProxy = await deploySystemAtCanonicalAddress();

    const Reactor = await ethers.getContractFactory("ClearlineReactor");
    reactor = await Reactor.deploy({ value: ethers.parseEther("0.1") });
    await reactor.waitForDeployment();

    const Vault = await ethers.getContractFactory("ClearlineVault");
    const Receiver = await ethers.getContractFactory("ClearlineCallbackReceiver");

    baseVault = await Vault.deploy();
    await baseVault.waitForDeployment();
    baseReceiver = await Receiver.deploy(
      SYSTEM_ADDR,
      await reactor.getAddress(),
      await baseVault.getAddress(),
      { value: ethers.parseEther("0.05") }
    );
    await baseReceiver.waitForDeployment();
    await baseVault.setCallbackReceiver(await baseReceiver.getAddress());

    unichainVault = await Vault.deploy();
    await unichainVault.waitForDeployment();
    unichainReceiver = await Receiver.deploy(
      SYSTEM_ADDR,
      await reactor.getAddress(),
      await unichainVault.getAddress(),
      { value: ethers.parseEther("0.05") }
    );
    await unichainReceiver.waitForDeployment();
    await unichainVault.setCallbackReceiver(await unichainReceiver.getAddress());

    await reactor.registerVault(BASE_CHAIN_ID, await baseVault.getAddress(), await baseReceiver.getAddress());
    await reactor.registerVault(UNICHAIN_CHAIN_ID, await unichainVault.getAddress(), await unichainReceiver.getAddress());
    await reactor.setPeerChain(BASE_CHAIN_ID, UNICHAIN_CHAIN_ID);
    await reactor.setPeerChain(UNICHAIN_CHAIN_ID, BASE_CHAIN_ID);
  });

  it("handles immediate withdrawals and FIFO queuing under utilization", async function () {
    await baseVault.connect(alice).deposit({ value: ethers.parseEther("0.02") });
    await baseVault.connect(alice).requestWithdrawal(ethers.parseEther("0.005"));
    expect(await baseVault.balances(alice.address)).to.equal(ethers.parseEther("0.015"));
    expect(await baseVault.activeQueueCount()).to.equal(0n);

    await baseVault.connect(owner).borrow(ethers.parseEther("0.012"));
    await expect(baseVault.connect(alice).requestWithdrawal(ethers.parseEther("0.010")))
      .to.emit(baseVault, "WithdrawalQueued");
    expect(await baseVault.activeQueueCount()).to.equal(1n);

    // Owner cannot borrow while withdrawal queue is active
    await expect(baseVault.connect(owner).borrow(ethers.parseEther("0.001")))
      .to.be.revertedWithCustomError(baseVault, "QueueActive");
  });

  it("executes full same-chain reactive loop on repay() and logs latency", async function () {
    await baseVault.connect(alice).deposit({ value: ethers.parseEther("0.01") });
    await baseVault.connect(bob).deposit({ value: ethers.parseEther("0.01") });
    await baseVault.connect(owner).borrow(ethers.parseEther("0.018"));

    const q1 = await (await baseVault.connect(alice).requestWithdrawal(ethers.parseEther("0.01"))).wait();
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(q1, baseVault.interface, "WithdrawalQueued", BASE_CHAIN_ID, 1)
    );
    const q2 = await (await baseVault.connect(bob).requestWithdrawal(ethers.parseEther("0.01"))).wait();
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(q2, baseVault.interface, "WithdrawalQueued", BASE_CHAIN_ID, 2)
    );
    expect(await reactor.trackedQueueCount(BASE_CHAIN_ID)).to.equal(2n);

    const aliceBefore = await ethers.provider.getBalance(alice.address);
    const bobBefore = await ethers.provider.getBalance(bob.address);

    await network.provider.send("evm_increaseTime", [2]);
    const repayReceipt = await (await baseVault.connect(owner).repay({ value: ethers.parseEther("0.018") })).wait();
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(repayReceipt, baseVault.interface, "LiquidityRestored", BASE_CHAIN_ID, 3)
    );

    expect(await sysProxy.queuedCount()).to.equal(1n);
    const relayReceipt = await (await sysProxy.relayCallback(0)).wait();
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(relayReceipt, baseVault.interface, "QueueSettled", BASE_CHAIN_ID, 4)
    );

    expect(await ethers.provider.getBalance(alice.address) - aliceBefore).to.equal(ethers.parseEther("0.01"));
    expect(await ethers.provider.getBalance(bob.address) - bobBefore).to.equal(ethers.parseEther("0.01"));
    expect(await baseVault.activeQueueCount()).to.equal(0n);
    expect(await reactor.trackedQueueCount(BASE_CHAIN_ID)).to.equal(0n);
    expect(await baseVault.lastLatencySeconds()).to.be.gte(2n);
  });

  it("triggers autonomous cross-chain standby activation from Unichain to Base and deduplicates replay", async function () {
    // Stage standby buffer on Base (84532)
    await baseVault.connect(owner).fundStandbyBuffer({ value: ethers.parseEther("0.02") });
    await baseVault.connect(alice).deposit({ value: ethers.parseEther("0.01") });
    await baseVault.connect(owner).borrow(ethers.parseEther("0.01"));

    const qTx = await (await baseVault.connect(alice).requestWithdrawal(ethers.parseEther("0.01"))).wait();
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(qTx, baseVault.interface, "WithdrawalQueued", BASE_CHAIN_ID, 10)
    );

    // Unichain (1301) has empty queue (qCount == 0) and receives a deposit -> autonomous rebalance to Base!
    const uniDep = await (await unichainVault.connect(bob).deposit({ value: ethers.parseEther("0.015") })).wait();
    const uniLog = buildLogRecord(uniDep, unichainVault.interface, "LiquidityRestored", UNICHAIN_CHAIN_ID, 11);

    await expect(sysProxy.dispatchLog(await reactor.getAddress(), uniLog))
      .to.emit(reactor, "CrossChainRebalanceDispatched")
      .withArgs(UNICHAIN_CHAIN_ID, BASE_CHAIN_ID, await baseReceiver.getAddress(), ethers.parseEther("0.015"), uniLog.txHash);

    const aliceBefore = await ethers.provider.getBalance(alice.address);
    await expect(sysProxy.relayCallback(0))
      .to.emit(baseVault, "CrossChainLiquidityActivated");

    expect(await ethers.provider.getBalance(alice.address) - aliceBefore).to.equal(ethers.parseEther("0.01"));
    expect(await baseVault.standbyBuffer()).to.equal(ethers.parseEther("0.01"));
    expect(await baseVault.standbyDeployed()).to.equal(ethers.parseEther("0.01"));

    // Replay of the identical origin log callback reverts with AlreadyProcessed
    const replayTx = await sysProxy.relayCallback(0);
    await expect(replayTx).to.emit(sysProxy, "CallbackRelayed");
    const logs = (await replayTx.wait()).logs.map((l) => sysProxy.interface.parseLog(l)).find((p) => p?.name === "CallbackRelayed");
    expect(logs.args.success).to.equal(false);

    // Repay on Base replenishes standbyBuffer BEFORE availableLiquidity
    await baseVault.connect(owner).repay({ value: ethers.parseEther("0.01") });
    expect(await baseVault.standbyBuffer()).to.equal(ethers.parseEther("0.02"));
    expect(await baseVault.standbyDeployed()).to.equal(0n);
    expect(await baseVault.availableLiquidity()).to.equal(0n);
  });

  it("unlinks middle/front O(1) cancellations, prevents head-of-line stalling, and continues multi-batch >10", async function () {
    await baseVault.connect(alice).deposit({ value: ethers.parseEther("0.015") });
    await baseVault.connect(bob).deposit({ value: ethers.parseEther("0.005") });
    await baseVault.connect(owner).borrow(ethers.parseEther("0.015")); // 0.005 available, insufficient for Alice's 0.01

    // Ticket 1 (Alice 0.01) blocks Ticket 2 (Bob 0.005), then Alice queues Ticket 3 (0.005)
    await baseVault.connect(alice).requestWithdrawal(ethers.parseEther("0.01"));
    await baseVault.connect(bob).requestWithdrawal(ethers.parseEther("0.005"));
    await baseVault.connect(alice).requestWithdrawal(ethers.parseEther("0.005"));

    // Seed Reactor with liquidity = 0.005 via repaid log earlier (deposit min amount emits LiquidityRestored)
    const depBob2 = await (await unichainVault.connect(bob).deposit({ value: ethers.parseEther("0.005") })).wait();
    expect(depBob2.status).to.equal(1);

    // First notify reactor of availableLiquidity on Base by depositing MIN_AMOUNT from owner (queue still blocked by 0.01)
    const minDep = await (await baseVault.connect(owner).deposit({ value: ethers.parseEther("0.0001") })).wait();
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(minDep, baseVault.interface, "LiquidityRestored", BASE_CHAIN_ID, 20)
    );

    // Alice cancels Ticket 1 -> uncovers Bob Ticket 2 (0.005) -> Reactor dispatches settle immediately!
    const cancelTx = await (await baseVault.connect(alice).cancelWithdrawal(1)).wait();
    const qBefore = await sysProxy.queuedCount();
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(cancelTx, baseVault.interface, "TicketCancelled", BASE_CHAIN_ID, 21)
    );
    expect(await sysProxy.queuedCount()).to.equal(qBefore + 1n);

    const bobBefore = await ethers.provider.getBalance(bob.address);
    await sysProxy.relayCallback(Number(qBefore));
    expect(await ethers.provider.getBalance(bob.address) - bobBefore).to.equal(ethers.parseEther("0.005"));
    expect(await baseVault.activeQueueCount()).to.equal(1n); // Ticket 3 still pending (only 0.0001 left)

    // Multi-batch > 10 test on UnichainVault
    await unichainVault.connect(alice).deposit({ value: ethers.parseEther("0.02") });
    await unichainVault.connect(owner).borrow(ethers.parseEther("0.025"));
    for (let i = 0; i < 12; i++) {
      await unichainVault.connect(alice).requestWithdrawal(ethers.parseEther("0.001"));
    }
    expect(await unichainVault.activeQueueCount()).to.equal(12n);
    const repay12 = await (await unichainVault.connect(owner).repay({ value: ethers.parseEther("0.025") })).wait();
    const startIdx = Number(await sysProxy.queuedCount());
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(repay12, unichainVault.interface, "LiquidityRestored", UNICHAIN_CHAIN_ID, 30)
    );
    // Batch 1 clears 10 tickets and emits QueueSettled(settledCount=10, activeQueueCount=2)
    const r1 = await (await sysProxy.relayCallback(startIdx)).wait();
    expect(await unichainVault.activeQueueCount()).to.equal(2n);
    // Reactor observes QueueSettled and chains Batch 2 automatically!
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(r1, unichainVault.interface, "QueueSettled", UNICHAIN_CHAIN_ID, 31)
    );
    expect(await sysProxy.queuedCount()).to.equal(BigInt(startIdx + 2));
    await sysProxy.relayCallback(startIdx + 1);
    expect(await unichainVault.activeQueueCount()).to.equal(0n);
  });

  it("defers reverting contract recipient to pull balance without halting FIFO queue", async function () {
    const Bad = await ethers.getContractFactory("RevertingRecipient");
    const bad = await Bad.deploy();
    await bad.waitForDeployment();

    await bad.depositToVault(await baseVault.getAddress(), { value: ethers.parseEther("0.005") });
    await baseVault.connect(alice).deposit({ value: ethers.parseEther("0.005") });
    await baseVault.connect(owner).borrow(ethers.parseEther("0.01"));

    await bad.requestWithdrawalFromVault(await baseVault.getAddress(), ethers.parseEther("0.005"));
    await baseVault.connect(alice).requestWithdrawal(ethers.parseEther("0.005"));

    const aliceBefore = await ethers.provider.getBalance(alice.address);
    const repay = await (await baseVault.connect(owner).repay({ value: ethers.parseEther("0.01") })).wait();
    const idx = Number(await sysProxy.queuedCount());
    await sysProxy.dispatchLog(
      await reactor.getAddress(),
      buildLogRecord(repay, baseVault.interface, "LiquidityRestored", BASE_CHAIN_ID, 40)
    );

    // Ticket 1 (RevertingRecipient) defers cleanly, Ticket 2 (Alice) still gets paid!
    await expect(sysProxy.relayCallback(idx)).to.emit(baseVault, "SettlementDeferred");
    expect(await ethers.provider.getBalance(alice.address) - aliceBefore).to.equal(ethers.parseEther("0.005"));
    expect(await baseVault.claimable(await bad.getAddress())).to.equal(ethers.parseEther("0.005"));

    await bad.setAcceptEth(true);
    await bad.claimFromVault(await baseVault.getAddress());
    expect(await ethers.provider.getBalance(await bad.getAddress())).to.equal(ethers.parseEther("0.005"));
  });

  it("enforces solvency isolation, callback authorization, dust floor, and monotonic log ordering", async function () {
    await baseVault.connect(alice).deposit({ value: ethers.parseEther("0.01") });

    // Draining 100% of ClearlineCallbackReceiver via AbstractPayer.pay() does not affect ClearlineVault ETH
    await sysProxy.billPayer(await baseReceiver.getAddress(), ethers.parseEther("0.05"));
    expect(await ethers.provider.getBalance(await baseReceiver.getAddress())).to.equal(0n);
    expect(await ethers.provider.getBalance(await baseVault.getAddress())).to.equal(ethers.parseEther("0.01"));

    // Reject stray ETH to ClearlineVault, dust amounts, non-proxy callbacks, spoofed reactive sender, spoofed react caller
    await expect(alice.sendTransaction({ to: await baseVault.getAddress(), value: 1000n }))
      .to.be.revertedWithCustomError(baseVault, "InvalidAmount");
    await expect(baseVault.connect(alice).deposit({ value: 1n }))
      .to.be.revertedWithCustomError(baseVault, "InvalidAmount");
    await expect(baseReceiver.connect(attacker).settleQueue(await reactor.getAddress(), 1n, ethers.ZeroHash))
      .to.be.revertedWithCustomError(baseReceiver, "NotAuthorized");

    // Impersonate SYSTEM to test wrong callbackSender_ check on AbstractCallback
    await network.provider.send("hardhat_impersonateAccount", [SYSTEM_ADDR]);
    await network.provider.send("hardhat_setBalance", [SYSTEM_ADDR, "0xDE0B6B3A7640000"]);
    const sysSigner = await ethers.getSigner(SYSTEM_ADDR);
    await expect(baseReceiver.connect(sysSigner).settleQueue(attacker.address, 1n, ethers.ZeroHash))
      .to.be.revertedWithCustomError(baseReceiver, "CallbackNotAuthorized");
    await network.provider.send("hardhat_stopImpersonatingAccount", [SYSTEM_ADDR]);

    // Spoofed caller or spoofed contractAddress on reactor.react()
    const dep = await (await baseVault.connect(bob).deposit({ value: ethers.parseEther("0.005") })).wait();
    const validLog = buildLogRecord(dep, baseVault.interface, "LiquidityRestored", BASE_CHAIN_ID, 50);
    await expect(reactor.connect(attacker).react(validLog))
      .to.be.revertedWithCustomError(reactor, "NotAuthorized");

    const spoofedContractLog = { ...validLog, contractAddress: attacker.address };
    const beforeCb = await sysProxy.queuedCount();
    await sysProxy.dispatchLog(await reactor.getAddress(), spoofedContractLog);
    expect(await sysProxy.queuedCount()).to.equal(beforeCb);

    // Out-of-order stale log cannot regress trackedQueueCount
    await baseVault.connect(owner).borrow(ethers.parseEther("0.015"));
    const q = await (await baseVault.connect(alice).requestWithdrawal(ethers.parseEther("0.005"))).wait();
    const newerLog = buildLogRecord(q, baseVault.interface, "WithdrawalQueued", BASE_CHAIN_ID, 51);
    await sysProxy.dispatchLog(await reactor.getAddress(), newerLog);
    expect(await reactor.trackedQueueCount(BASE_CHAIN_ID)).to.equal(1n);

    // Older Settlement log with blockNumber - 1 is ignored for trackedQueueCount
    const olderLog = { ...validLog, blockNumber: newerLog.blockNumber - 1n };
    await sysProxy.dispatchLog(await reactor.getAddress(), olderLog);
    expect(await reactor.trackedQueueCount(BASE_CHAIN_ID)).to.equal(1n);
  });
});
