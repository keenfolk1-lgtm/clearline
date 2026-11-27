// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IReactive } from "./lib/reactive-omni/interfaces/IReactive.sol";
import { ISystemContract } from "./lib/reactive-omni/interfaces/ISystemContract.sol";
import { AbstractReactive } from "./lib/reactive-omni/base/AbstractReactive.sol";

/// @title ClearlineReactor
/// @notice Reactive Network contract on Lasna monitoring ClearlineVault events across Base Sepolia
/// and Unichain Sepolia, dispatching zero-keeper same-chain settlements and cross-chain rebalances.
contract ClearlineReactor is AbstractReactive {
    uint64 public constant CALLBACK_GAS_LIMIT = 1_000_000;

    uint256 private constant TOPIC_WITHDRAWAL_QUEUED = uint256(
        keccak256("WithdrawalQueued(uint256,uint256,address,uint256,uint256,uint256,uint64)")
    );
    uint256 private constant TOPIC_TICKET_CANCELLED = uint256(
        keccak256("TicketCancelled(uint256,uint256,address,uint256,uint256)")
    );
    uint256 private constant TOPIC_LIQUIDITY_RESTORED = uint256(
        keccak256("LiquidityRestored(uint256,address,uint256,uint256,uint256,uint256,uint64)")
    );
    uint256 private constant TOPIC_QUEUE_SETTLED = uint256(
        keccak256("QueueSettled(uint256,uint256,uint256,uint256,uint256,uint256,uint64,uint64,uint64,bytes32)")
    );

    address public immutable owner;

    mapping(uint256 => address) public vaultByChain;
    mapping(uint256 => address) public receiverByChain;
    mapping(uint256 => uint256) public peerChain;
    mapping(uint256 => uint256) public trackedQueueCount;
    mapping(uint256 => uint256) public trackedHeadAmount;
    mapping(uint256 => uint256) public trackedLiquidity;
    mapping(uint256 => uint256) public lastEventOrderKey;

    error ZeroAddress();
    error InvalidChainId();
    error Unauthorized();

    event VaultRegistered(uint256 indexed chainId, address indexed vault, address indexed receiver);
    event PeerChainLinked(uint256 indexed chainId, uint256 indexed peerChainId);
    event ReactiveSettlementDispatched(uint256 indexed chainId, address indexed receiver, uint256 queueCount, bytes32 originTxHash);
    event CrossChainRebalanceDispatched(
        uint256 indexed sourceChainId,
        uint256 indexed targetChainId,
        address indexed targetReceiver,
        uint256 maxActivate,
        bytes32 originTxHash
    );

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    constructor() payable {
        owner = msg.sender;
    }

    /// @notice Registers a chain's vault & isolated callback receiver and subscribes to the 4 exact event topics.
    function registerVault(uint256 chainId_, address vault_, address receiver_) external onlyOwner {
        if (chainId_ == 0) revert InvalidChainId();
        if (vault_ == address(0) || receiver_ == address(0)) revert ZeroAddress();

        address oldVault = vaultByChain[chainId_];
        if (oldVault != address(0)) {
            _setSubscriptions(chainId_, oldVault, false);
        }

        vaultByChain[chainId_] = vault_;
        receiverByChain[chainId_] = receiver_;
        trackedQueueCount[chainId_] = 0;
        trackedHeadAmount[chainId_] = 0;
        trackedLiquidity[chainId_] = 0;
        lastEventOrderKey[chainId_] = 0;

        _setSubscriptions(chainId_, vault_, true);
        emit VaultRegistered(chainId_, vault_, receiver_);
    }

    /// @notice Links two vaults so surplus liquidity restored on one chain activates standby liquidity on the other.
    function setPeerChain(uint256 chainId_, uint256 peerChainId_) external onlyOwner {
        if (chainId_ == 0 || peerChainId_ == chainId_) revert InvalidChainId();
        peerChain[chainId_] = peerChainId_;
        emit PeerChainLinked(chainId_, peerChainId_);
    }

    /// @inheritdoc IReactive
    function react(IReactive.LogRecord calldata log_) external onlySystem {
        if (log_.contractAddress == address(0) || log_.contractAddress != vaultByChain[log_.chainId]) {
            return;
        }

        uint256 orderKey = (log_.blockNumber << 64) | uint64(log_.logIndex);
        bool isNewer = orderKey > lastEventOrderKey[log_.chainId];

        if (log_.topic0 == TOPIC_WITHDRAWAL_QUEUED && log_.opCode == 3) {
            (, , uint256 qCount, uint256 headAmt, ) = abi.decode(log_.data, (address, uint256, uint256, uint256, uint64));
            if (isNewer) {
                lastEventOrderKey[log_.chainId] = orderKey;
                trackedQueueCount[log_.chainId] = qCount;
                trackedHeadAmount[log_.chainId] = headAmt;
            }
            return;
        }

        if (log_.topic0 == TOPIC_TICKET_CANCELLED && log_.opCode == 3) {
            (, uint256 qCount, uint256 headAmt) = abi.decode(log_.data, (address, uint256, uint256));
            if (isNewer) {
                lastEventOrderKey[log_.chainId] = orderKey;
                trackedQueueCount[log_.chainId] = qCount;
                trackedHeadAmount[log_.chainId] = headAmt;
            }
            if (qCount > 0 && trackedLiquidity[log_.chainId] >= headAmt && headAmt > 0) {
                _dispatchSettle(log_.chainId, qCount, uint64(block.timestamp), bytes32(log_.txHash));
            }
            return;
        }

        if (log_.topic0 == TOPIC_LIQUIDITY_RESTORED && log_.opCode == 3) {
            (, uint256 avail, uint256 qCount, uint256 headAmt, uint64 originTs) =
                abi.decode(log_.data, (uint256, uint256, uint256, uint256, uint64));

            if (isNewer) {
                lastEventOrderKey[log_.chainId] = orderKey;
                trackedQueueCount[log_.chainId] = qCount;
                trackedHeadAmount[log_.chainId] = headAmt;
                trackedLiquidity[log_.chainId] = avail;
            }

            if (qCount > 0 && avail >= headAmt && headAmt > 0) {
                _dispatchSettle(log_.chainId, qCount, originTs, bytes32(log_.txHash));
            } else if (qCount == 0 && avail > 0) {
                uint256 peer = peerChain[log_.chainId];
                address targetReceiver = receiverByChain[peer];
                if (peer != 0 && targetReceiver != address(0) && trackedQueueCount[peer] > 0) {
                    bytes memory payload = abi.encodeWithSignature(
                        "receiveCrossChainRebalance(address,uint256,uint256,uint64,bytes32,uint256)",
                        address(0),
                        log_.chainId,
                        avail,
                        originTs,
                        bytes32(log_.txHash),
                        log_.logIndex
                    );
                    SYSTEM.requestCallbackV_1_0(
                        ISystemContract.CallbackConfiguration_V_1_0({
                            chainId: peer,
                            recipient: targetReceiver,
                            gasLimit: CALLBACK_GAS_LIMIT,
                            payload: payload
                        })
                    );
                    emit CrossChainRebalanceDispatched(
                        log_.chainId,
                        peer,
                        targetReceiver,
                        avail,
                        bytes32(log_.txHash)
                    );
                }
            }
            return;
        }

        if (log_.topic0 == TOPIC_QUEUE_SETTLED && log_.opCode == 2) {
            (
                uint256 settledCount,
                ,
                uint256 avail,
                uint256 qCount,
                uint256 nextHeadAmt,
                uint64 originTs,
                ,
                ,
            ) = abi.decode(log_.data, (uint256, uint256, uint256, uint256, uint256, uint64, uint64, uint64, bytes32));

            if (isNewer) {
                lastEventOrderKey[log_.chainId] = orderKey;
                trackedQueueCount[log_.chainId] = qCount;
                trackedHeadAmount[log_.chainId] = nextHeadAmt;
                trackedLiquidity[log_.chainId] = avail;
            }

            if (settledCount > 0 && qCount > 0 && avail >= nextHeadAmt && nextHeadAmt > 0) {
                _dispatchSettle(log_.chainId, qCount, originTs, bytes32(log_.txHash));
            }
            return;
        }
    }

    /// @notice Allows anyone to clear outstanding debt to SYSTEM using the contract's lREACT balance.
    function coverDebt() external {
        _coverDebt();
    }

    function _dispatchSettle(uint256 chainId_, uint256 qCount_, uint64 originTs_, bytes32 originTxHash_) internal {
        address targetReceiver = receiverByChain[chainId_];
        if (targetReceiver == address(0)) return;

        bytes memory payload = abi.encodeWithSignature(
            "settleQueue(address,uint64,bytes32)",
            address(0),
            originTs_,
            originTxHash_
        );
        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: chainId_,
                recipient: targetReceiver,
                gasLimit: CALLBACK_GAS_LIMIT,
                payload: payload
            })
        );
        emit ReactiveSettlementDispatched(chainId_, targetReceiver, qCount_, originTxHash_);
    }

    function _setSubscriptions(uint256 chainId_, address vault_, bool enable_) internal {
        uint256[4] memory topics = [
            TOPIC_WITHDRAWAL_QUEUED,
            TOPIC_TICKET_CANCELLED,
            TOPIC_LIQUIDITY_RESTORED,
            TOPIC_QUEUE_SETTLED
        ];
        for (uint256 i = 0; i < 4; i++) {
            if (enable_) {
                SYSTEM.subscribe(chainId_, vault_, topics[i], REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
            } else {
                SYSTEM.unsubscribe(chainId_, vault_, topics[i], REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
            }
        }
    }
}
