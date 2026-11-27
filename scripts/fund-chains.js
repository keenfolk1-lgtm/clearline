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

const RPCS = {
  ethSepolia: "https://ethereum-sepolia-rpc.publicnode.com",
  baseSepolia: "https://sepolia.base.org",
  unichainSepolia: "https://sepolia.unichain.org",
  lasna: "https://lasna-rpc.rnk.dev/",
};

const CONTRACTS = {
  reactiveFaucet: "0x9b9BB25f1A81078C544C829c5EB7822d747Cf434",
  baseL1Bridge: "0xfd0Bf71F60660E2f608ed56e1659C450eB113120",
  unichainL1Bridge: "0xea58fcA6849d79EAd1f26608855c2D6407d54Ce2",
};

const FAUCET_ABI = ["function request(address receiver) external payable"];
const BRIDGE_ABI = ["function depositETH(uint32 _minGasLimit, bytes calldata _extraData) external payable"];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getBalances(providers, address) {
  const [ethBal, baseBal, uniBal, lasnaBal] = await Promise.all([
    providers.eth.getBalance(address),
    providers.base.getBalance(address),
    providers.uni.getBalance(address),
    providers.lasna.getBalance(address),
  ]);
  return { ethBal, baseBal, uniBal, lasnaBal };
}

async function main() {
  const rootDir = path.resolve(__dirname, "..");
  const env = loadEnvLocal(path.join(rootDir, ".env.local"));
  if (!env.DEPLOYER_PRIVATE_KEY) {
    throw new Error("Missing DEPLOYER_PRIVATE_KEY in .env.local");
  }

  const ethProvider = new ethers.JsonRpcProvider(RPCS.ethSepolia, 11155111);
  const baseProvider = new ethers.JsonRpcProvider(RPCS.baseSepolia, 84532);
  const uniProvider = new ethers.JsonRpcProvider(RPCS.unichainSepolia, 1301);
  const lasnaProvider = new ethers.JsonRpcProvider(RPCS.lasna, 5318007);

  const wallet = new ethers.Wallet(env.DEPLOYER_PRIVATE_KEY, ethProvider);
  const addr = wallet.address;
  const providers = { eth: ethProvider, base: baseProvider, uni: uniProvider, lasna: lasnaProvider };

  const initial = await getBalances(providers, addr);
  console.log("Deployer:", addr);
  console.log("Initial Ethereum Sepolia:", ethers.formatEther(initial.ethBal), "ETH");
  console.log("Initial Base Sepolia:", ethers.formatEther(initial.baseBal), "ETH");
  console.log("Initial Unichain Sepolia:", ethers.formatEther(initial.uniBal), "ETH");
  console.log("Initial Reactive Lasna:", ethers.formatEther(initial.lasnaBal), "lREACT");

  const faucet = new ethers.Contract(CONTRACTS.reactiveFaucet, FAUCET_ABI, wallet);
  const baseBridge = new ethers.Contract(CONTRACTS.baseL1Bridge, BRIDGE_ABI, wallet);
  const uniBridge = new ethers.Contract(CONTRACTS.unichainL1Bridge, BRIDGE_ABI, wallet);

  const amountLasnaEth = ethers.parseEther("0.025");
  const amountBaseEth = ethers.parseEther("0.015");
  const amountUniEth = ethers.parseEther("0.008");

  const txRecords = {};

  if (initial.lasnaBal < ethers.parseEther("2.0")) {
    console.log("\n[1/3] Requesting 2.5 lREACT from Reactive Sepolia faucet (0.025 ETH)...");
    const tx1 = await faucet.request(addr, { value: amountLasnaEth });
    console.log("  Sent tx:", tx1.hash);
    const r1 = await tx1.wait(1);
    console.log("  Confirmed in Eth Sepolia block:", r1.blockNumber, "gasUsed:", r1.gasUsed.toString());
    txRecords.reactiveFaucetTx = tx1.hash;
  } else {
    console.log("\n[1/3] Reactive Lasna already funded, skipping faucet tx.");
  }

  if (initial.baseBal < ethers.parseEther("0.014")) {
    console.log("\n[2/3] Bridging 0.015 ETH to Base Sepolia via L1StandardBridge...");
    const tx2 = await baseBridge.depositETH(200000, "0x", { value: amountBaseEth });
    console.log("  Sent tx:", tx2.hash);
    const r2 = await tx2.wait(1);
    console.log("  Confirmed in Eth Sepolia block:", r2.blockNumber, "gasUsed:", r2.gasUsed.toString());
    txRecords.baseBridgeTx = tx2.hash;
  } else {
    console.log("\n[2/3] Base Sepolia already funded, skipping bridge tx.");
  }

  if (initial.uniBal < ethers.parseEther("0.007")) {
    console.log("\n[3/3] Bridging 0.008 ETH to Unichain Sepolia via L1StandardBridge...");
    const tx3 = await uniBridge.depositETH(200000, "0x", { value: amountUniEth });
    console.log("  Sent tx:", tx3.hash);
    const r3 = await tx3.wait(1);
    console.log("  Confirmed in Eth Sepolia block:", r3.blockNumber, "gasUsed:", r3.gasUsed.toString());
    txRecords.unichainBridgeTx = tx3.hash;
  } else {
    console.log("\n[3/3] Unichain Sepolia already funded, skipping bridge tx.");
  }

  const verifyDir = path.join(rootDir, ".verify");
  fs.mkdirSync(verifyDir, { recursive: true });
  fs.writeFileSync(path.join(verifyDir, "funding_txs.json"), JSON.stringify(txRecords, null, 2));

  console.log("\nPolling destination chain balances (up to 4 minutes)...");
  const targetLasna = ethers.parseEther("2.0");
  const targetBase = ethers.parseEther("0.014");
  const targetUni = ethers.parseEther("0.007");

  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const b = await getBalances(providers, addr);
    console.log(
      `  [${new Date().toISOString()}] Eth: ${ethers.formatEther(b.ethBal)} | Base: ${ethers.formatEther(b.baseBal)} | Uni: ${ethers.formatEther(b.uniBal)} | Lasna: ${ethers.formatEther(b.lasnaBal)}`
    );
    if (b.lasnaBal >= targetLasna && b.baseBal >= targetBase && b.uniBal >= targetUni) {
      console.log("\nAll 3 destination chains funded!");
      return;
    }
    await sleep(15_000);
  }

  const finalB = await getBalances(providers, addr);
  console.error("Timed out waiting for all destination balances:", {
    eth: ethers.formatEther(finalB.ethBal),
    base: ethers.formatEther(finalB.baseBal),
    uni: ethers.formatEther(finalB.uniBal),
    lasna: ethers.formatEther(finalB.lasnaBal),
  });
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
