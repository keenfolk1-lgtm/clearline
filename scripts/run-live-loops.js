const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

function loadEnvLocal(filePath) {
  const out = {};
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function loadArtifact(rootDir, relPath) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, "artifacts", "contracts", relPath), "utf8"));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForTrackedQueue(reactor, chainId, expectedCount, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const q = await reactor.trackedQueueCount(chainId);
    if (q === BigInt(expectedCount)) {
      return;
    }
    await sleep(2_000);
  }
  throw new Error(`Timed out waiting for reactor.trackedQueueCount(${chainId}) == ${expectedCount}`);
}

async function findRecentLog(contract, eventName, fromBlock, predicate) {
  const filter = contract.filters[eventName]();
  const logs = await contract.queryFilter(filter, fromBlock, "latest");
  for (const log of logs) {
    if (!predicate || predicate(log)) {
      return log;
    }
  }
  return null;
}

async function runSameChainCycle(cycleIndex, baseWallet, baseVault, baseProvider, reactor, lasnaProvider) {
  const withdrawAmount = ethers.parseEther("0.0004");
  console.log(`\n--- Same-Chain Cycle #${cycleIndex} (Base Sepolia 200ms) ---`);

  const reqTx = await baseVault.requestWithdrawal(withdrawAmount);
  await reqTx.wait(1);
  console.log(`  requestWithdrawal(0.0004 ETH) tx=${reqTx.hash}`);

  await waitForTrackedQueue(reactor, 84532, 1, 60_000);
  console.log("  Reactor indexed trackedQueueCount(84532) == 1");

  const lasnaStartBlock = await lasnaProvider.getBlockNumber();
  const baseStartBlock = await baseProvider.getBlockNumber();

  const wallStart = Date.now();
  const repayTx = await baseVault.repay({ value: withdrawAmount });
  const repayReceipt = await repayTx.wait(1);
  const originBlock = await baseProvider.getBlock(repayReceipt.blockNumber);
  const originTs = Number(originBlock.timestamp);
  console.log(`  repay() confirmed tx=${repayTx.hash} block=${repayReceipt.blockNumber} T0=${originTs}`);

  const deadline = Date.now() + 120_000;
  let queueSettledLog = null;
  while (Date.now() < deadline) {
    const snap = await baseVault.getVaultSnapshot();
    if (snap.activeQueueCount_ === 0n && snap.lastCallbackOriginTx_.toLowerCase() === repayTx.hash.toLowerCase()) {
      queueSettledLog = await findRecentLog(
        baseVault,
        "QueueSettled",
        baseStartBlock,
        (l) => l.args.originTxHash.toLowerCase() === repayTx.hash.toLowerCase()
      );
      if (queueSettledLog) break;
    }
    await sleep(1_500);
  }

  if (!queueSettledLog) {
    throw new Error(`Cycle #${cycleIndex}: timed out waiting for QueueSettled callback for ${repayTx.hash}`);
  }

  const wallClockMs = Date.now() - wallStart;
  const callbackReceipt = await queueSettledLog.getTransactionReceipt();
  const callbackBlock = await baseProvider.getBlock(callbackReceipt.blockNumber);
  const settledTs = Number(callbackBlock.timestamp);

  let lasnaLog = await findRecentLog(
    reactor,
    "ReactiveSettlementDispatched",
    lasnaStartBlock,
    (l) => l.args.originTxHash.toLowerCase() === repayTx.hash.toLowerCase()
  );
  if (!lasnaLog) {
    await sleep(3_000);
    lasnaLog = await findRecentLog(
      reactor,
      "ReactiveSettlementDispatched",
      Math.max(0, lasnaStartBlock - 20),
      (l) => l.args.originTxHash.toLowerCase() === repayTx.hash.toLowerCase()
    );
  }

  let lasnaTxHash = null;
  let lasnaBlockNum = null;
  let lasnaTs = null;
  if (lasnaLog) {
    lasnaTxHash = lasnaLog.transactionHash;
    lasnaBlockNum = lasnaLog.blockNumber;
    const lb = await lasnaProvider.getBlock(lasnaBlockNum);
    lasnaTs = Number(lb.timestamp);
  }

  const onChainLatencySec = Number(queueSettledLog.args.latencySeconds);
  const row = {
    cycle: cycleIndex,
    type: "same-chain",
    sourceChainId: 84532,
    targetChainId: 84532,
    amountEth: "0.0004",
    requestTxHash: reqTx.hash,
    originTxHash: repayTx.hash,
    originBlock: repayReceipt.blockNumber,
    originTimestamp: originTs,
    lasnaTxHash,
    lasnaBlock: lasnaBlockNum,
    lasnaTimestamp: lasnaTs,
    callbackTxHash: queueSettledLog.transactionHash,
    callbackBlock: callbackReceipt.blockNumber,
    settledTimestamp: settledTs,
    onChainLatencySeconds: onChainLatencySec,
    wallClockMs,
  };

  console.log(
    `  SETTLED cycle #${cycleIndex}: callbackTx=${row.callbackTxHash} onChainLatency=${onChainLatencySec}s wallClock=${wallClockMs}ms`
  );
  return row;
}

async function main() {
  const rootDir = path.resolve(__dirname, "..");
  const env = loadEnvLocal(path.join(rootDir, ".env.local"));
  const manifestPath = path.join(rootDir, ".verify", "live_deployments.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  const lasnaProvider = new ethers.JsonRpcProvider(manifest.lasna.rpc, manifest.lasna.chainId);
  const baseProvider = new ethers.JsonRpcProvider(manifest.baseSepolia.rpc, manifest.baseSepolia.chainId);
  const uniProvider = new ethers.JsonRpcProvider(manifest.unichainSepolia.rpc, manifest.unichainSepolia.chainId);

  const baseWallet = new ethers.Wallet(env.DEPLOYER_PRIVATE_KEY, baseProvider);
  const uniWallet = new ethers.Wallet(env.DEPLOYER_PRIVATE_KEY, uniProvider);

  const vaultArtifact = loadArtifact(rootDir, "ClearlineVault.sol/ClearlineVault.json");
  const reactorArtifact = loadArtifact(rootDir, "ClearlineReactor.sol/ClearlineReactor.json");

  const baseVault = new ethers.Contract(manifest.baseSepolia.vault, vaultArtifact.abi, baseWallet);
  const uniVault = new ethers.Contract(manifest.unichainSepolia.vault, vaultArtifact.abi, uniWallet);
  const reactor = new ethers.Contract(manifest.lasna.reactor, reactorArtifact.abi, lasnaProvider);

  console.log("Setting up Base Sepolia Vault (deposit 0.0015 ETH + borrow 0.0015 ETH)...");
  const depTx = await baseVault.deposit({ value: ethers.parseEther("0.0015") });
  await depTx.wait(1);
  const borrowTx = await baseVault.borrow(ethers.parseEther("0.0015"));
  await borrowTx.wait(1);
  console.log(`  depositTx=${depTx.hash}`);
  console.log(`  borrowTx=${borrowTx.hash}`);

  manifest.loops.sameChainRuns = [];
  for (let i = 1; i <= 3; i++) {
    const row = await runSameChainCycle(i, baseWallet, baseVault, baseProvider, reactor, lasnaProvider);
    manifest.loops.sameChainRuns.push(row);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }

  console.log("\n=== Loop B: Autonomous Cross-Chain Unichain (1301) -> Base (84532) Rebalance ===");
  const crossReqAmount = ethers.parseEther("0.0003");
  const reqCrossTx = await baseVault.requestWithdrawal(crossReqAmount);
  await reqCrossTx.wait(1);
  console.log(`  Base queued 0.0003 ETH tx=${reqCrossTx.hash}`);

  await waitForTrackedQueue(reactor, 84532, 1, 60_000);
  console.log("  Reactor indexed trackedQueueCount(84532) == 1");

  const lasnaStartBlock = await lasnaProvider.getBlockNumber();
  const baseStartBlock = await baseProvider.getBlockNumber();

  const wallStart = Date.now();
  const uniDepositTx = await uniVault.deposit({ value: ethers.parseEther("0.0005") });
  const uniReceipt = await uniDepositTx.wait(1);
  const uniBlock = await uniProvider.getBlock(uniReceipt.blockNumber);
  const originTs = Number(uniBlock.timestamp);
  console.log(`  Unichain deposit(0.0005 ETH) confirmed tx=${uniDepositTx.hash} T0=${originTs}`);

  const deadline = Date.now() + 120_000;
  let crossActivatedLog = null;
  let crossSettledLog = null;
  while (Date.now() < deadline) {
    const snap = await baseVault.getVaultSnapshot();
    if (snap.activeQueueCount_ === 0n && snap.lastCallbackOriginTx_.toLowerCase() === uniDepositTx.hash.toLowerCase()) {
      crossActivatedLog = await findRecentLog(
        baseVault,
        "CrossChainLiquidityActivated",
        baseStartBlock,
        (l) => l.args.originTxHash.toLowerCase() === uniDepositTx.hash.toLowerCase()
      );
      crossSettledLog = await findRecentLog(
        baseVault,
        "QueueSettled",
        baseStartBlock,
        (l) => l.args.originTxHash.toLowerCase() === uniDepositTx.hash.toLowerCase()
      );
      if (crossActivatedLog && crossSettledLog) break;
    }
    await sleep(1_500);
  }

  if (!crossActivatedLog || !crossSettledLog) {
    throw new Error(`Cross-chain callback timed out for Unichain tx ${uniDepositTx.hash}`);
  }

  const wallClockMs = Date.now() - wallStart;
  const cbReceipt = await crossSettledLog.getTransactionReceipt();
  const cbBlock = await baseProvider.getBlock(cbReceipt.blockNumber);
  const settledTs = Number(cbBlock.timestamp);

  let lasnaCrossLog = await findRecentLog(
    reactor,
    "CrossChainRebalanceDispatched",
    lasnaStartBlock,
    (l) => l.args.originTxHash.toLowerCase() === uniDepositTx.hash.toLowerCase()
  );
  if (!lasnaCrossLog) {
    await sleep(3_000);
    lasnaCrossLog = await findRecentLog(
      reactor,
      "CrossChainRebalanceDispatched",
      Math.max(0, lasnaStartBlock - 20),
      (l) => l.args.originTxHash.toLowerCase() === uniDepositTx.hash.toLowerCase()
    );
  }

  let lasnaTxHash = null;
  let lasnaBlockNum = null;
  let lasnaTs = null;
  if (lasnaCrossLog) {
    lasnaTxHash = lasnaCrossLog.transactionHash;
    lasnaBlockNum = lasnaCrossLog.blockNumber;
    const lb = await lasnaProvider.getBlock(lasnaBlockNum);
    lasnaTs = Number(lb.timestamp);
  }

  const snapAfterCross = await baseVault.getVaultSnapshot();
  console.log(
    `  CROSS-CHAIN ACTIVATED: amount=${ethers.formatEther(crossActivatedLog.args.activatedAmount)} ETH, standbyDeployed=${ethers.formatEther(snapAfterCross.standbyDeployed_)} ETH, latency=${Number(crossSettledLog.args.latencySeconds)}s`
  );

  // Repay the final 0.0003 ETH on Base to demonstrate standbyBuffer conservation refill
  const refillTx = await baseVault.repay({ value: crossReqAmount });
  await refillTx.wait(1);
  const snapFinal = await baseVault.getVaultSnapshot();
  console.log(
    `  Final repay() refilled standbyBuffer=${ethers.formatEther(snapFinal.standbyBuffer_)} ETH, standbyDeployed=${ethers.formatEther(snapFinal.standbyDeployed_)} ETH (tx=${refillTx.hash})`
  );

  const latencies = manifest.loops.sameChainRuns.map((r) => r.onChainLatencySeconds).sort((a, b) => a - b);
  manifest.loops.setup = {
    depositTx: depTx.hash,
    borrowTx: borrowTx.hash,
  };
  manifest.loops.crossChainRun = {
    type: "cross-chain",
    sourceChainId: 1301,
    targetChainId: 84532,
    requestTxHash: reqCrossTx.hash,
    originTxHash: uniDepositTx.hash,
    originBlock: uniReceipt.blockNumber,
    originTimestamp: originTs,
    lasnaTxHash,
    lasnaBlock: lasnaBlockNum,
    lasnaTimestamp: lasnaTs,
    callbackTxHash: crossSettledLog.transactionHash,
    callbackBlock: cbReceipt.blockNumber,
    settledTimestamp: settledTs,
    activatedAmountEth: ethers.formatEther(crossActivatedLog.args.activatedAmount),
    onChainLatencySeconds: Number(crossSettledLog.args.latencySeconds),
    wallClockMs,
    standbyRefillTxHash: refillTx.hash,
    finalStandbyBufferEth: ethers.formatEther(snapFinal.standbyBuffer_),
    finalStandbyDeployedEth: ethers.formatEther(snapFinal.standbyDeployed_),
  };
  manifest.loops.summary = {
    sameChainMinSec: latencies[0],
    sameChainMedianSec: latencies[Math.floor(latencies.length / 2)],
    sameChainMaxSec: latencies[latencies.length - 1],
    crossChainSec: manifest.loops.crossChainRun.onChainLatencySeconds,
  };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log("\nAll live loops complete! Updated .verify/live_deployments.json");
  console.log("Summary:", manifest.loops.summary);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
