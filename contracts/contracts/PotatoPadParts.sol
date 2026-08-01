// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PotatoFeeLocker} from "./PotatoFeeLocker.sol";
import {PotatoTokenFactory} from "./PotatoTokenFactory.sol";
import {INonfungiblePositionManager, IWETH9} from "./interfaces/IUniswapV3.sol";

/// @title PotatoPadParts
/// @notice Creates the two contracts a pad needs at birth — its
///         {PotatoFeeLocker} and its {PotatoTokenFactory} — in that order,
///         because the factory bakes the locker's address into every token's
///         constructor args. Stateless, ownerless, immutable, one job.
///
/// @dev    WHY THIS EXISTS. Both children must be created DURING
///         {PotatoPad-initialize}, so that their immutable `pad` is the PROXY
///         address and one locker plus one token factory serve the pad across
///         every future upgrade. But `initialize` is runtime code, so
///         `new PotatoFeeLocker(...)` and `new PotatoTokenFactory(...)` inside it
///         drag both contracts' creation code into the pad's own runtime. The
///         token factory alone carries the creation bytecode of two token types,
///         which is precisely why {PotatoTokenFactory} was split out of the pad
///         in the first place — folding it back in would undo that and blow the
///         24,576-byte EIP-170 limit.
///
///         When these were created in the pad's CONSTRUCTOR, their code lived in
///         the pad's creation bytecode and never reached runtime. Going
///         upgradeable is what moved it. Holding it here instead keeps the pad's
///         runtime lean, at the cost of one extra CALL during a
///         once-per-pad-lifetime initialization.
///
///         TRUST. Permissionless — anyone may call {deploy} with any arguments —
///         because nothing here is authoritative to anyone but the caller. A pad
///         adopts only the pair returned by its OWN call, and re-reads every
///         field off both contracts to confirm they match what it just committed
///         to storage.
///
///         Be precise about what that buys: it catches WIRING MISTAKES (a stale
///         parts contract, a locker built for a different pad or treasury, a
///         factory carrying the wrong supply or anti-snipe window) and forces any
///         hostile deployer to at least present correct wiring. It does NOT make
///         a hostile deployer safe — a contract that merely reports the right
///         values while behaving arbitrarily would still be adopted. This is a
///         deploy-time trusted input, exactly like the position manager and WETH
///         addresses passed alongside it. Deploy it via `scripts/deployPad.ts`,
///         which builds a fresh one per pad.
contract PotatoPadParts {
    /// @notice Creates a locker and a token factory, both bound to `pad`.
    /// @param pad The launchpad they will serve (the {PotatoPadProxy} address).
    function deploy(
        address pad,
        INonfungiblePositionManager positionManager,
        IWETH9 weth,
        address treasury,
        uint256 totalSupply,
        uint256 maxWallet,
        uint256 antiSnipeBlocks
    ) external returns (PotatoFeeLocker locker, PotatoTokenFactory tokenFactory) {
        locker = new PotatoFeeLocker(pad, positionManager, weth, treasury);
        // Order matters: the factory bakes the locker's address into every
        // token's constructor args (the locker must be anti-snipe/reward exempt).
        tokenFactory = new PotatoTokenFactory(
            pad,
            address(positionManager),
            address(locker),
            address(weth),
            totalSupply,
            maxWallet,
            antiSnipeBlocks
        );
    }
}
