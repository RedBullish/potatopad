// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// @title PotatoPadProxy
/// @notice THE PotatoPad address. This is the contract every user calls, every
///         pool is created by, and every launch event is emitted from — forever.
///         {PotatoPad} implementations behind it can be swapped; this address
///         cannot.
///
///         Why it exists: before this, shipping new pad logic meant deploying a
///         new pad. Every redeploy stranded its predecessor's launches behind a
///         dead address, stranded that pad's fee locker along with them, and
///         forced the frontend to carry a hand-maintained list of legacy pads
///         with per-deploy block ranges just to keep old tokens visible. With
///         this proxy, upgrading the logic changes none of that.
///
/// @dev    Deliberately a bare, unmodified {ERC1967Proxy} — no extra storage, no
///         extra logic, no admin functions. Upgrade authority lives in the
///         implementation (UUPS, gated on {PotatoPad-owner}), so there is nothing
///         here to get wrong and nothing here that can ever be changed.
///         Subclassed only so explorers, verifiers and terminals display the name
///         "PotatoPadProxy" rather than a generic "ERC1967Proxy".
///
///         The implementation slot is the standard EIP-1967 slot
///         (`keccak256("eip1967.proxy.implementation") - 1`), so every explorer
///         and indexer resolves and shows the current logic contract for free.
contract PotatoPadProxy is ERC1967Proxy {
    /// @param implementation The initial {PotatoPad} logic contract.
    /// @param data ABI-encoded `PotatoPad.initialize(...)` call, delegatecalled
    ///        here in the constructor so the pad can never exist unconfigured.
    ///        Must be non-empty.
    constructor(address implementation, bytes memory data)
        payable
        ERC1967Proxy(implementation, data)
    {}
}
