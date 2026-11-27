// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IPayable } from "./lib/reactive-omni/interfaces/IPayable.sol";
import { AbstractCallback } from "./lib/reactive-omni/base/AbstractCallback.sol";

interface IClearlineVaultCallbackTarget {
    function settleQueueFromCallback(uint64 originTimestamp, bytes32 originTxHash) external;
    function receiveCrossChainRebalanceFromCallback(
        uint256 sourceChainId,
        uint256 maxActivate,
        uint64 originTimestamp,
        bytes32 originTxHash,
        uint256 originLogIndex
    ) external;
}

/// @title ClearlineCallbackReceiver
/// @notice Isolated Reactive Callback Proxy receiver holding only gas reserves so AbstractPayer billing
/// cannot touch LP principal inside ClearlineVault.
contract ClearlineCallbackReceiver is AbstractCallback {
    address public immutable owner;
    IClearlineVaultCallbackTarget public immutable vault;

    error ZeroAddress();
    error InvalidAmount();
    error InsufficientGasReserve(uint256 required_, uint256 available_);

    event GasReserveFunded(address indexed funder, uint256 amount, uint256 balance);
    event GasReserveWithdrawn(address indexed to, uint256 amount, uint256 remaining);

    constructor(IPayable callbackProxy_, address callbackSender_, address vault_)
        payable
        AbstractCallback(callbackProxy_, callbackSender_)
    {
        if (address(callbackProxy_) == address(0) || callbackSender_ == address(0) || vault_ == address(0)) {
            revert ZeroAddress();
        }
        owner = msg.sender;
        vault = IClearlineVaultCallbackTarget(vault_);
    }

    receive() external payable override {
        emit GasReserveFunded(msg.sender, msg.value, address(this).balance);
    }

    /// @notice Forwards authenticated same-chain settlement callbacks to ClearlineVault.
    function settleQueue(address reactive_, uint64 originTimestamp, bytes32 originTxHash)
        external
        onlyServiceProvider
        onlyCallbackSender(reactive_)
    {
        vault.settleQueueFromCallback(originTimestamp, originTxHash);
    }

    /// @notice Forwards authenticated cross-chain standby activation callbacks to ClearlineVault.
    function receiveCrossChainRebalance(
        address reactive_,
        uint256 sourceChainId,
        uint256 maxActivate,
        uint64 originTimestamp,
        bytes32 originTxHash,
        uint256 originLogIndex
    ) external onlyServiceProvider onlyCallbackSender(reactive_) {
        vault.receiveCrossChainRebalanceFromCallback(
            sourceChainId,
            maxActivate,
            originTimestamp,
            originTxHash,
            originLogIndex
        );
    }

    /// @notice Allows anyone to settle callback proxy debt from the receiver's gas balance.
    function coverDebt() external {
        uint256 owed = _SERVICE_PROVIDER.debt(address(this));
        if (owed > address(this).balance) {
            revert InsufficientGasReserve(owed, address(this).balance);
        }
        _coverDebt();
    }

    /// @notice Lets the owner withdraw unused callback gas reserves.
    function withdrawGasReserve(uint256 amount) external {
        if (msg.sender != owner) revert NotAuthorized(msg.sender, owner);
        if (amount == 0 || amount > address(this).balance) revert InvalidAmount();
        _pay(payable(owner), amount);
        emit GasReserveWithdrawn(owner, amount, address(this).balance);
    }
}
