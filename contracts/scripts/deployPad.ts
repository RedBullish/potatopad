import { ethers } from "hardhat";
import type { AddressLike, BigNumberish } from "ethers";

/**
 * Deployment config for a pad — exactly the arguments `PotatoPad.initialize`
 * takes (and, before the pad went upgradeable, the arguments its constructor
 * took).
 */
export interface PadConfig {
  treasury: AddressLike;
  startFdvWei: BigNumberish;
  topFdvWei: BigNumberish;
  antiSnipeBlocks: BigNumberish;
  v3Factory: AddressLike;
  positionManager: AddressLike;
  weth: AddressLike;
  owner: AddressLike;
  bannedWords: string[];
}

/**
 * Deploys a fresh pad: implementation + {PotatoPadProxy}, initialized atomically
 * inside the proxy constructor. The proxy's `initialize` call creates this pad's
 * one and only fee locker and token factory (via {PotatoPadParts}) and verifies
 * both before adopting them.
 *
 * SINGLE SOURCE OF TRUTH for "how a pad comes into existence" — scripts, demos
 * and tests all route through here so none of them can accidentally exercise a
 * bare implementation (bricked by `_disableInitializers`) or a proxy left
 * uninitialized.
 *
 * Returns the proxy typed as `PotatoPad`, i.e. THE pad address: the creator of
 * every pool it opens, the emitter of every launch event, and the only address
 * any caller, indexer or terminal ever needs to know.
 */
export async function deployPad(cfg: PadConfig) {
  const impl = await (await ethers.getContractFactory("PotatoPad")).deploy();
  await impl.waitForDeployment();

  // Stateless, ownerless, reusable across pads — a fresh one per pad is simply
  // the least surprising default. The pad verifies whatever it returns.
  const parts = await (await ethers.getContractFactory("PotatoPadParts")).deploy();
  await parts.waitForDeployment();

  const initData = impl.interface.encodeFunctionData("initialize", [
    await parts.getAddress(),
    cfg.treasury,
    cfg.startFdvWei,
    cfg.topFdvWei,
    cfg.antiSnipeBlocks,
    cfg.v3Factory,
    cfg.positionManager,
    cfg.weth,
    cfg.owner,
    cfg.bannedWords,
  ]);

  const proxy = await (
    await ethers.getContractFactory("PotatoPadProxy")
  ).deploy(await impl.getAddress(), initData);
  await proxy.waitForDeployment();

  // Everything downstream talks to the PROXY through the pad's ABI.
  const pad = await ethers.getContractAt("PotatoPad", await proxy.getAddress());
  return { pad, impl, proxy, parts };
}
