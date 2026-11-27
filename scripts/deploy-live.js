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

const CHAINS = {
  lasna: {
    chainId: 5318007,
    name: "Reactive Lasna",
    rpc: "https://lasna-rpc.rnk.dev/",
    explorer: "https://lasna.reactscan.net",
    systemContract: "0x8888888888888888888888888888888888888888",
  },
  baseSepolia: {
    chainId: 84532,
    name: "Base Sepolia",
    rpc: "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org",
    callbackProxy: "0x476F44b11F5C942c58f4c8E3d0300E5710743585",
  },
  unichainSepolia: {
    chainId: 1301,
    name: "Unichain Sepolia",
    rpc: "https://sepolia.unichain.org",
    explorer: "https://sepolia.uniscan.xyz",
    callbackProxy: "0x775c9B990ADe401060B78D0e98684eEf8d2466C1",
  },
};

const PAYABLE_PROXY_ABI = [
  "function depositTo(address target) external payable",
  "function debt(address target) external view returns (uint256)",
  "function reserves(address target) external view returns (uint256)",
];

const LASNA_OPTS = {
  maxPriorityFeePerGas: 1_000_000n,
  maxFeePerGas: 200_000_000_000n,
};

async function deployContract(factory, args, label, txOpts = {}) {
  const contract = await factory.deploy(...args, txOpts);
  const deployTx = contract.deploymentTransaction();
  console.log(`  Deploying ${label}... tx=${deployTx.hash}`);
  await contract.waitForDeployment();
  const receipt = await deployTx.wait(1);
  const address = await contract.getAddress();
  console.log(`  Deployed ${label} at ${address} (block ${receipt.blockNumber})`);
  return { contract, address, txHash: deployTx.hash, blockNumber: receipt.blockNumber };
}

async function deployOriginSide(rootDir, chainCfg, wallet, reactorAddr, proxyDepositEth, receiverDirectEth, standbyEth) {
  const vaultArtifact = loadArtifact(rootDir, "ClearlineVault.sol/ClearlineVault.json");
  const receiverArtifact = loadArtifact(rootDir, "ClearlineCallbackReceiver.sol/ClearlineCallbackReceiver.json");

  const vaultFactory = new ethers.ContractFactory(vaultArtifact.abi, vaultArtifact.bytecode, wallet);
  const vaultDep = await deployContract(vaultFactory, [], `${chainCfg.name} ClearlineVault`);

  const receiverFactory = new ethers.ContractFactory(receiverArtifact.abi, receiverArtifact.bytecode, wallet);
  const receiverDep = await deployContract(
    receiverFactory,
    [chainCfg.callbackProxy, reactorAddr, vaultDep.address],
    `${chainCfg.name} ClearlineCallbackReceiver`
  );

  const txSet = await vaultDep.contract.setCallbackReceiver(receiverDep.address);
  await txSet.wait(1);
  console.log(`  setCallbackReceiver tx=${txSet.hash}`);

  const proxy = new ethers.Contract(chainCfg.callbackProxy, PAYABLE_PROXY_ABI, wallet);
  const txDep = await proxy.depositTo(receiverDep.address, { value: ethers.parseEther(proxyDepositEth) });
  await txDep.wait(1);
  console.log(`  CallbackProxy.depositTo(${proxyDepositEth} ETH) tx=${txDep.hash}`);

  const txDirect = await wallet.sendTransaction({
    to: receiverDep.address,
    value: ethers.parseEther(receiverDirectEth),
  });
  await txDirect.wait(1);
  console.log(`  Direct receiver gas reserve (${receiverDirectEth} ETH) tx=${txDirect.hash}`);

  let standbyTxHash = null;
  if (standbyEth) {
    const txStandby = await vaultDep.contract.fundStandbyBuffer({ value: ethers.parseEther(standbyEth) });
    await txStandby.wait(1);
    standbyTxHash = txStandby.hash;
    console.log(`  fundStandbyBuffer(${standbyEth} ETH) tx=${txStandby.hash}`);
  }

  return {
    chainId: chainCfg.chainId,
    name: chainCfg.name,
    rpc: chainCfg.rpc,
    explorer: chainCfg.explorer,
    callbackProxy: chainCfg.callbackProxy,
    vault: vaultDep.address,
    vaultDeployTx: vaultDep.txHash,
    vaultDeployBlock: vaultDep.blockNumber,
    receiver: receiverDep.address,
    receiverDeployTx: receiverDep.txHash,
    receiverDeployBlock: receiverDep.blockNumber,
    setCallbackReceiverTx: txSet.hash,
    proxyDepositTx: txDep.hash,
    directReserveTx: txDirect.hash,
    standbyTx: standbyTxHash,
  };
}

async function main() {
  const rootDir = path.resolve(__dirname, "..");
  const env = loadEnvLocal(path.join(rootDir, ".env.local"));
  if (!env.DEPLOYER_PRIVATE_KEY) {
    throw new Error("Missing DEPLOYER_PRIVATE_KEY in .env.local");
  }

  const lasnaProvider = new ethers.JsonRpcProvider(CHAINS.lasna.rpc, CHAINS.lasna.chainId);
  const baseProvider = new ethers.JsonRpcProvider(CHAINS.baseSepolia.rpc, CHAINS.baseSepolia.chainId);
  const uniProvider = new ethers.JsonRpcProvider(CHAINS.unichainSepolia.rpc, CHAINS.unichainSepolia.chainId);

  const lasnaWallet = new ethers.Wallet(env.DEPLOYER_PRIVATE_KEY, lasnaProvider);
  const baseWallet = new ethers.Wallet(env.DEPLOYER_PRIVATE_KEY, baseProvider);
  const uniWallet = new ethers.Wallet(env.DEPLOYER_PRIVATE_KEY, uniProvider);

  console.log("Deployer:", lasnaWallet.address);
  console.log("\n=== Step 1: Deploying ClearlineReactor on Reactive Lasna (5318007) ===");
  const reactorArtifact = loadArtifact(rootDir, "ClearlineReactor.sol/ClearlineReactor.json");
  const reactorFactory = new ethers.ContractFactory(reactorArtifact.abi, reactorArtifact.bytecode, lasnaWallet);
  const reactorDep = await deployContract(reactorFactory, [], "ClearlineReactor", LASNA_OPTS);

  const system = new ethers.Contract(CHAINS.lasna.systemContract, PAYABLE_PROXY_ABI, lasnaWallet);
  const txSysDep = await system.depositTo(reactorDep.address, { value: ethers.parseEther("1.2"), ...LASNA_OPTS });
  await txSysDep.wait(1);
  console.log(`  SYSTEM.depositTo(1.2 lREACT) tx=${txSysDep.hash}`);

  const txReactorDirect = await lasnaWallet.sendTransaction({
    to: reactorDep.address,
    value: ethers.parseEther("0.2"),
    ...LASNA_OPTS,
  });
  await txReactorDirect.wait(1);
  console.log(`  Direct reactor fallback (0.2 lREACT) tx=${txReactorDirect.hash}`);

  const debt = await system.debt(reactorDep.address);
  const reserves = await system.reserves(reactorDep.address);
  console.log(`  Verified Lasna SYSTEM debt=${debt.toString()} reserves=${ethers.formatEther(reserves)} lREACT`);

  console.log("\n=== Step 2: Deploying Base Sepolia (84532) Vault & CallbackReceiver ===");
  const baseDeployed = await deployOriginSide(
    rootDir,
    CHAINS.baseSepolia,
    baseWallet,
    reactorDep.address,
    "0.004",
    "0.002",
    "0.0015"
  );

  console.log("\n=== Step 3: Deploying Unichain Sepolia (1301) Vault & CallbackReceiver ===");
  const uniDeployed = await deployOriginSide(
    rootDir,
    CHAINS.unichainSepolia,
    uniWallet,
    reactorDep.address,
    "0.0025",
    "0.001",
    null
  );

  console.log("\n=== Step 4: Wiring Subscriptions & Peer Links on ClearlineReactor ===");
  const txRegBase = await reactorDep.contract.registerVault(84532, baseDeployed.vault, baseDeployed.receiver, LASNA_OPTS);
  await txRegBase.wait(1);
  console.log(`  registerVault(84532) tx=${txRegBase.hash}`);

  const txRegUni = await reactorDep.contract.registerVault(1301, uniDeployed.vault, uniDeployed.receiver, LASNA_OPTS);
  await txRegUni.wait(1);
  console.log(`  registerVault(1301) tx=${txRegUni.hash}`);

  const txPeerBase = await reactorDep.contract.setPeerChain(84532, 1301, LASNA_OPTS);
  await txPeerBase.wait(1);
  console.log(`  setPeerChain(84532 -> 1301) tx=${txPeerBase.hash}`);

  const txPeerUni = await reactorDep.contract.setPeerChain(1301, 84532, LASNA_OPTS);
  await txPeerUni.wait(1);
  console.log(`  setPeerChain(1301 -> 84532) tx=${txPeerUni.hash}`);

  const onChainBaseVault = await reactorDep.contract.vaultByChain(84532);
  const onChainUniVault = await reactorDep.contract.vaultByChain(1301);
  const onChainPeerUniToBase = await reactorDep.contract.peerChain(1301);
  console.log(
    `  Verified reactor state: baseVault=${onChainBaseVault} uniVault=${onChainUniVault} peer(1301)=${onChainPeerUniToBase}`
  );

  const out = {
    deployedAt: new Date().toISOString(),
    deployer: lasnaWallet.address,
    lasna: {
      chainId: CHAINS.lasna.chainId,
      name: CHAINS.lasna.name,
      rpc: CHAINS.lasna.rpc,
      explorer: CHAINS.lasna.explorer,
      systemContract: CHAINS.lasna.systemContract,
      reactor: reactorDep.address,
      reactorDeployTx: reactorDep.txHash,
      reactorDeployBlock: reactorDep.blockNumber,
      systemDepositTx: txSysDep.hash,
      directReserveTx: txReactorDirect.hash,
      registerBaseTx: txRegBase.hash,
      registerUniTx: txRegUni.hash,
      setPeerBaseTx: txPeerBase.hash,
      setPeerUniTx: txPeerUni.hash,
    },
    baseSepolia: baseDeployed,
    unichainSepolia: uniDeployed,
    loops: {
      sameChainRuns: [],
      crossChainRun: null,
    },
  };

  const verifyDir = path.join(rootDir, ".verify");
  fs.mkdirSync(verifyDir, { recursive: true });
  fs.writeFileSync(path.join(verifyDir, "live_deployments.json"), JSON.stringify(out, null, 2));
  console.log("\nSaved deployment manifest to .verify/live_deployments.json");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
