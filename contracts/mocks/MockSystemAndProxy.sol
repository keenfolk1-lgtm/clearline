// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IReactive } from "../lib/reactive-omni/interfaces/IReactive.sol";
import { ISystemContract } from "../lib/reactive-omni/interfaces/ISystemContract.sol";

/// @title MockSystemAndProxy
/// @notice Hardhat test double replicating Reactive SYSTEM (`0x8888...8888`) and Callback Proxy
/// first-160-bit sender injection.
contract MockSystemAndProxy is ISystemContract {
    mapping(address => uint256) public override debt;
    mapping(address => uint256) public proxyDeposits;

    struct QueuedCallback {
        uint256 chainId;
        address recipient;
        uint64 gasLimit;
        bytes payload;
        address sender;
    }

    QueuedCallback[] public queuedCallbacks;
    uint256 public subscriptionCount;

    event Subscribed(uint256 indexed chainId, address indexed contractAddr, uint256 topic0);
    event Unsubscribed(uint256 indexed chainId, address indexed contractAddr, uint256 topic0);
    event CallbackRequested(uint256 indexed chainId, address indexed sender, address indexed recipient, uint64 gasLimit, bytes payload);
    event CallbackRelayed(uint256 indexed index, bool success, bytes returnData);

    receive() external payable override {}

    function depositTo(address recipient) external payable {
        proxyDeposits[recipient] += msg.value;
    }

    function setDebt(address payer, uint256 amount) external {
        debt[payer] = amount;
    }

    function billPayer(address payer, uint256 amount) external {
        (bool ok,) = payer.call(abi.encodeWithSignature("pay(uint256)", amount));
        require(ok, "pay() failed");
    }

    function subscribe(uint256 chainId_, address contract_, uint256 topic0_, uint256, uint256, uint256) external override {
        subscriptionCount += 1;
        emit Subscribed(chainId_, contract_, topic0_);
    }

    function unsubscribe(uint256 chainId_, address contract_, uint256 topic0_, uint256, uint256, uint256) external override {
        if (subscriptionCount > 0) subscriptionCount -= 1;
        emit Unsubscribed(chainId_, contract_, topic0_);
    }

    function requestCallback(CallbackVersion, bytes memory config_) external override {
        ISystemContract.CallbackConfiguration_V_1_0 memory cfg =
            abi.decode(config_, (ISystemContract.CallbackConfiguration_V_1_0));
        _enqueue(cfg);
    }

    function requestCallbackV_1_0(CallbackConfiguration_V_1_0 memory config_) external override {
        _enqueue(config_);
    }

    function dispatchLog(address reactor, IReactive.LogRecord calldata log_) external {
        IReactive(payable(reactor)).react(log_);
    }

    /// @notice Relays the callback at `index` and injects `sender` into calldata bytes [4:36].
    function relayCallback(uint256 index) external returns (bool ok, bytes memory ret) {
        QueuedCallback memory q = queuedCallbacks[index];
        bytes memory injected = _injectSender(q.payload, q.sender);
        (ok, ret) = q.recipient.call{ gas: q.gasLimit }(injected);
        emit CallbackRelayed(index, ok, ret);
    }

    function queuedCount() external view returns (uint256) {
        return queuedCallbacks.length;
    }

    function _enqueue(CallbackConfiguration_V_1_0 memory cfg) internal {
        queuedCallbacks.push(
            QueuedCallback({
                chainId: cfg.chainId,
                recipient: cfg.recipient,
                gasLimit: cfg.gasLimit,
                payload: cfg.payload,
                sender: msg.sender
            })
        );
        emit CallbackRequested(cfg.chainId, msg.sender, cfg.recipient, cfg.gasLimit, cfg.payload);
    }

    function _injectSender(bytes memory payload, address sender) internal pure returns (bytes memory out) {
        require(payload.length >= 36, "payload too short for sender injection");
        out = new bytes(payload.length);
        for (uint256 i = 0; i < payload.length; i++) {
            out[i] = payload[i];
        }
        bytes memory encodedSender = abi.encode(sender);
        for (uint256 i = 0; i < 32; i++) {
            out[4 + i] = encodedSender[i];
        }
    }
}
