require("@nomicfoundation/hardhat-chai-matchers");
require("@nomicfoundation/hardhat-ethers");

module.exports = {
  solidity: {
    version: "0.8.29",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  networks: {
    hardhat: {},
    lasna: {
      url: "https://lasna-rpc.rnk.dev/",
      chainId: 5318007,
    },
    baseSepolia: {
      url: "https://sepolia.base.org",
      chainId: 84532,
    },
    unichainSepolia: {
      url: "https://sepolia.unichain.org",
      chainId: 1301,
    },
  },
};
