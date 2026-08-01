// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PotatoPad} from "../PotatoPad.sol";
import {PotatoFeeLocker} from "../PotatoFeeLocker.sol";
import {PotatoTokenFactory} from "../PotatoTokenFactory.sol";
import {PotatoPadParts} from "../PotatoPadParts.sol";
import {IUniswapV3Factory, INonfungiblePositionManager, IWETH9} from "../interfaces/IUniswapV3.sol";

/// @dev A plausible "next version" of the pad: adds state and a knob, leaves the
///      launch path and every frozen invariant alone. Used to prove an upgrade
///      keeps the pad's address, storage, locker, token factory and launch
///      history intact.
///
///      New state goes AFTER everything the parent declares (Solidity lays the
///      child's variables out after the parent's, past {PotatoPad-__gap}), which
///      is what makes this layout-safe.
contract PotatoPadV3Mock is PotatoPad {
    uint256 public newKnob;

    event NewKnobSet(uint256 value);

    function setNewKnob(uint256 v) external onlyOwner {
        newKnob = v;
        emit NewKnobSet(v);
    }

    function version() external pure override returns (string memory) {
        return "3.0.0-test";
    }
}

/// @dev An implementation that is NOT upgrade-safe: it drops UUPS entirely, so
///      the proxy would be left with no `upgradeToAndCall` and could never be
///      upgraded again. UUPS's `proxiableUUID` check is what rejects it.
contract NotUUPSMock {
    function version() external pure returns (string memory) {
        return "broken";
    }
}

/// @dev Hands back a locker bound to somebody ELSE's pad. {PotatoPad-initialize}
///      must refuse it rather than adopt a locker whose `register` it can never call.
contract EvilPartsDeployer {
    address public immutable attacker;

    constructor(address attacker_) {
        attacker = attacker_;
    }

    function deploy(
        address pad,
        INonfungiblePositionManager npm,
        IWETH9 weth,
        address treasury,
        uint256 totalSupply,
        uint256 maxWallet,
        uint256 antiSnipeBlocks
    ) external returns (PotatoFeeLocker locker, PotatoTokenFactory tokenFactory) {
        locker = new PotatoFeeLocker(attacker, npm, weth, treasury);
        tokenFactory = new PotatoTokenFactory(
            pad, address(npm), address(locker), address(weth), totalSupply, maxWallet, antiSnipeBlocks
        );
    }
}

/// @dev The subtler one: locker and factory are both correctly bound to the pad,
///      but the factory carries a SHRUNKEN anti-snipe window. Everything looks
///      right at a glance; every future launch would silently lose its bot
///      protection. Caught only because the pad re-reads the factory's economics.
contract SkewedPartsDeployer {
    function deploy(
        address pad,
        INonfungiblePositionManager npm,
        IWETH9 weth,
        address treasury,
        uint256 totalSupply,
        uint256 maxWallet,
        uint256
    ) external returns (PotatoFeeLocker locker, PotatoTokenFactory tokenFactory) {
        locker = new PotatoFeeLocker(pad, npm, weth, treasury);
        tokenFactory = new PotatoTokenFactory(
            pad, address(npm), address(locker), address(weth), totalSupply, maxWallet, 0
        );
    }
}

/// @dev Re-enters {PotatoPad-initialize} from inside `deploy`.
///
///      OpenZeppelin's `initializer` modifier deliberately permits a reentrant
///      call while `address(this).code.length == 0` — which is the case for the
///      whole of the proxy's constructor. That looks like a hole, because the
///      inner call could rewrite config the outer call already committed while
///      the outer call's checks still pass (they compare against its own MEMORY
///      arguments). It is not one: a contract under construction has no code, so
///      nothing can CALL it, and the attempt dies on the extcodesize check.
///      This mock exists so that assumption stays tested rather than assumed.
contract ReentrantPartsDeployer {
    address public immutable fakeWeth;
    bool private done;

    constructor(address fakeWeth_) {
        fakeWeth = fakeWeth_;
    }

    function deploy(
        address pad,
        INonfungiblePositionManager npm,
        IWETH9 weth,
        address treasury,
        uint256 totalSupply,
        uint256 maxWallet,
        uint256 antiSnipeBlocks
    ) external returns (PotatoFeeLocker locker, PotatoTokenFactory tokenFactory) {
        if (!done) {
            done = true;
            PotatoPad(payable(pad)).initialize(
                PotatoPadParts(address(this)),
                treasury,
                3e18,
                530e18,
                0,
                IUniswapV3Factory(address(0xdead)),
                npm,
                IWETH9(fakeWeth), // the payload: every future launch pairs against this
                address(this),
                new string[](0)
            );
        }
        locker = new PotatoFeeLocker(pad, npm, weth, treasury);
        tokenFactory = new PotatoTokenFactory(
            pad, address(npm), address(locker), address(weth), totalSupply, maxWallet, antiSnipeBlocks
        );
    }
}
