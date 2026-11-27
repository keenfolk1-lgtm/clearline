// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

interface IClearlineVaultClient {
    function deposit() external payable;
    function requestWithdrawal(uint256 amount) external returns (uint256);
    function claimDeferred() external;
}

/// @title RevertingRecipient
/// @notice Test helper simulating a contract LP that initially rejects push ETH transfers.
contract RevertingRecipient {
    bool public acceptEth;

    receive() external payable {
        require(acceptEth, "ETH rejected");
    }

    function setAcceptEth(bool accept_) external {
        acceptEth = accept_;
    }

    function depositToVault(address vault) external payable {
        IClearlineVaultClient(vault).deposit{ value: msg.value }();
    }

    function requestWithdrawalFromVault(address vault, uint256 amount) external returns (uint256) {
        return IClearlineVaultClient(vault).requestWithdrawal(amount);
    }

    function claimFromVault(address vault) external {
        IClearlineVaultClient(vault).claimDeferred();
    }
}
