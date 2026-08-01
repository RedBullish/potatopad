import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

import FactoryArtifact from "@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json";
import NPMArtifact from "@uniswap/v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json";
import { hasV3Stack, requireV3Stack } from "./lib/canonical";
import { verifyOnBlockscout } from "./lib/verify";

import { deployPad } from "./deployPad";

/**
 * Deploys PotatoPad.
 *
 * - On live networks (baseSepolia) it points at the canonical Uniswap V3 +
 *   WETH deployments and the production treasury.
 * - On hardhat/localhost it deploys the whole Uniswap V3 stack from the
 *   official npm artifacts first, so the demo is fully self-contained.
 *
 * Env overrides:
 *   TREASURY           fee recipient             (default: PotatoPad treasury)
 *   START_FDV_ETH      launch/open FDV in ETH    (default: 3   ≈ $6k)
 *   TOP_FDV_ETH        range-ceiling FDV in ETH  (default: 530 ≈ $1M)
 *   ANTI_SNIPE_BLOCKS  max-wallet (2%) window    (default: 1200 ≈ 2min at Robinhood's 0.1s blocks)
 */
// Uniswap V3 addresses per network now live in scripts/lib/canonical.ts, shared
// with deploy-curve.ts. They used to be duplicated verbatim in both files, so
// adding a chain to only one of them was a silent failure.
const DEFAULT_TREASURY = "0xd3358b1F39A6a71911c6e33717D185F99d43e80d";

// Seed the on-chain anti-vampire blacklist with the curated "ancient" runners'
// names AND symbols (they differ). Owner-updatable post-deploy via setBanned().
const ANCIENT_BANNED = [
  "CASHCAT", "Cash Cat",
  "TENDIES",
  "JUGGERNAUT", "The Juggernaut",
  "FOX", "Robin Hood",
  "WISHBONE",
  "STONKS",
  "DFV", "DeepFuckingValue",
  "meow",
  "GME", "GameStop",
];

async function main() {
  const [deployer] = await ethers.getSigners();
  const treasury = process.env.TREASURY || DEFAULT_TREASURY;
  // Blacklist admin. Defaults to the treasury; can only block new launches by
  // name — never touches existing tokens/funds. Consider a multisig in prod.
  const owner = process.env.OWNER || treasury;

  const isLocal = network.name === "hardhat" || network.name === "localhost";
  // Direct-to-Uniswap-V3 single-sided launch: tokens open at START_FDV and the
  // locked LP range tops out at TOP_FDV (both fully-diluted valuations, in ETH).
  const startFdv = ethers.parseEther(process.env.START_FDV_ETH || "3");
  const topFdv = ethers.parseEther(process.env.TOP_FDV_ETH || "530");
  const antiSnipeBlocks = BigInt(process.env.ANTI_SNIPE_BLOCKS || "1200");

  console.log(`network:   ${network.name}`);
  console.log(`deployer:  ${deployer.address}`);
  console.log(`treasury:  ${treasury}`);
  console.log(`owner:     ${owner}  (blacklist admin; ${ANCIENT_BANNED.length} words seeded)`);
  console.log(`open FDV:  ${ethers.formatEther(startFdv)} ETH  ->  top FDV: ${ethers.formatEther(topFdv)} ETH`);
  console.log(`anti-snipe: ${antiSnipeBlocks} blocks (max wallet 2%)\n`);

  let factory: string, npm: string, weth: string;
  if (hasV3Stack(network.name)) {
    ({ factory, npm, weth } = requireV3Stack(network.name));
  } else if (isLocal) {
    const wethC = await (await ethers.getContractFactory("WETH9")).deploy();
    const factoryC = await (await ethers.getContractFactoryFromArtifact(FactoryArtifact)).deploy();
    const npmC = await (
      await ethers.getContractFactoryFromArtifact(NPMArtifact)
    ).deploy(factoryC.target, wethC.target, ethers.ZeroAddress);
    [factory, npm, weth] = [factoryC.target as string, npmC.target as string, wethC.target as string];
    console.log(`local WETH9:                      ${weth}`);
    console.log(`local UniswapV3Factory:           ${factory}`);
    console.log(`local NonfungiblePositionManager: ${npm}\n`);
  } else {
    throw new Error(`no Uniswap V3 addresses configured for network '${network.name}'`);
  }

  // Implementation + {PotatoPadProxy}. `pad` is the PROXY — the permanent
  // address that creates every pool and emits every launch event. Upgrades
  // replace `impl`; this address never changes again.
  const { pad, impl, parts } = await deployPad({
    treasury, startFdvWei: startFdv, topFdvWei: topFdv, antiSnipeBlocks,
    v3Factory: factory, positionManager: npm, weth, owner,
    bannedWords: ANCIENT_BANNED,
  });
  const locker = await pad.locker();
  const tokenFactory = await pad.tokenFactory();
  const [actualStart, actualTop] = await Promise.all([pad.actualStartFdv(), pad.actualTopFdv()]);

  console.log(`PotatoPad (proxy):  ${pad.target}   <-- THE pad address, forever`);
  console.log(`  implementation:   ${impl.target}   <-- upgradeable; the proxy above is not`);
  console.log(`  partsDeployer:    ${parts.target}`);
  console.log(`PotatoFeeLocker:    ${locker}`);
  console.log(`PotatoTokenFactory: ${tokenFactory}  (CREATE2 deployer for launches)`);
  console.log(
    `actual open FDV: ${ethers.formatEther(actualStart)} ETH  |  top FDV: ${ethers.formatEther(actualTop)} ETH`,
  );

  const out = {
    network: network.name,
    // The proxy — the permanent, canonical pad address. This is what the
    // frontend, indexers and terminals record; it does NOT change on upgrade.
    pad: pad.target,
    // The logic behind it at the time of this deploy. Bump via scripts/upgrade.ts.
    implementation: impl.target,
    partsDeployer: parts.target,
    locker,
    // INVARIANT: the token's on-chain "created by". Must not change on upgrade.
    tokenFactory,
    tokenCreationCodeHash: ethers.keccak256(
      (await ethers.getContractFactory("PotatoToken")).bytecode,
    ),
    treasury,
    owner,
    bannedSeed: ANCIENT_BANNED,
    startFdv: startFdv.toString(),
    topFdv: topFdv.toString(),
    antiSnipeBlocks: antiSnipeBlocks.toString(),
    v3Factory: factory,
    positionManager: npm,
    weth,
  };
  const file = path.join(__dirname, `../deployments.${network.name}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${file}`);

  // Self-verify the pad and its locker on the chain's Blockscout, best-effort.
  // Never throws (see verifyOnBlockscout) and skips local chains automatically.
  // The pad creates its own tokenFactory internally, whose ctor args are not in
  // hand here, so we verify what we constructed directly: the pad and the locker.
  if (!isLocal) {
    console.log(`\nverifying on ${network.name} Blockscout (best-effort)...`);
    // The IMPLEMENTATION takes no constructor args now; the proxy takes the impl
    // address plus the initialize calldata. Verify each separately so explorers
    // resolve the pair and show the pad's real ABI at the proxy address.
    await verifyOnBlockscout(impl.target as string, "contracts/PotatoPad.sol:PotatoPad", []);
    await verifyOnBlockscout(locker as string, "contracts/PotatoFeeLocker.sol:PotatoFeeLocker", [
      pad.target, npm, weth, treasury,
    ]);
    await verifyOnBlockscout(parts.target as string, "contracts/PotatoPadParts.sol:PotatoPadParts", []);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
