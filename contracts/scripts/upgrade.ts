import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Points the live pad at a new implementation. The pad ADDRESS does not change,
 * so every already-launched token keeps its provenance, the fee locker and token
 * factory keep serving them, and the frontend needs no new legacy-pad entry.
 *
 *   npx hardhat run scripts/upgrade.ts --network <net>
 *
 * Re-read the upgrade invariants in PotatoPad.sol's header before shipping a new
 * implementation. The preflight below enforces the three that are mechanically
 * checkable and refuses to deploy anything if one has moved.
 */

/** Event signatures that MUST NOT change — indexers and terminals key on these. */
const FROZEN_EVENTS = [
  "TokenCreated(address,address,string,string,address,string,string,string,string)",
  "Launched(address,address,uint256,uint128,uint256)",
  "DevBuy(address,address,uint256,uint256)",
  "RewardTokenLaunched(address,address,uint16,uint16)",
];

async function main() {
  const file = path.join(__dirname, `../deployments.${network.name}.json`);
  if (!fs.existsSync(file)) throw new Error(`no deployment record at ${file}`);
  const d = JSON.parse(fs.readFileSync(file, "utf8"));

  const pad = await ethers.getContractAt("PotatoPad", d.pad);
  const [signer] = await ethers.getSigners();

  const owner = await pad.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`signer ${signer.address} is not the pad owner (${owner})`);
  }

  console.log(`pad (unchanged):  ${d.pad}`);
  console.log(`current impl:     ${d.implementation ?? "(unrecorded)"}  v${await pad.version()}`);

  const next = await ethers.getContractFactory("PotatoPad");

  // --- INVARIANT 1: event signatures ---------------------------------------
  for (const sig of FROZEN_EVENTS) {
    const name = sig.slice(0, sig.indexOf("("));
    const frag = next.interface.getEvent(name);
    if (!frag || frag.format("sighash") !== sig) {
      throw new Error(
        `ABORT: event ${name} changed shape.\n  was: ${sig}\n  now: ${frag?.format("sighash") ?? "MISSING"}\n` +
          `  Indexers and launchpad listings match on the event topic. Changing it de-lists the pad.`
      );
    }
  }

  // --- INVARIANT 2: token creation code ------------------------------------
  const tokenCodeHash = ethers.keccak256(
    (await ethers.getContractFactory("PotatoToken")).bytecode
  );
  if (d.tokenCreationCodeHash && d.tokenCreationCodeHash !== tokenCodeHash) {
    throw new Error(
      `ABORT: PotatoToken creation code changed.\n  was: ${d.tokenCreationCodeHash}\n  now: ${tokenCodeHash}\n` +
        `  This changes the CREATE2 derivation for every future launch. If that is genuinely\n` +
        `  intended, update tokenCreationCodeHash in the deployment record deliberately.`
    );
  }

  // --- INVARIANT 3: the token factory is the token's "created by" -----------
  const factoryBefore = await pad.tokenFactory();
  if (d.tokenFactory && d.tokenFactory.toLowerCase() !== factoryBefore.toLowerCase()) {
    throw new Error(
      `ABORT: tokenFactory already differs from the deployment record.\n` +
        `  recorded: ${d.tokenFactory}\n  on-chain: ${factoryBefore}`
    );
  }
  console.log("preflight OK: event signatures, token creation code and tokenFactory all unchanged");

  // --- deploy and switch ----------------------------------------------------
  const impl = await next.deploy();
  await impl.waitForDeployment();
  console.log(`new impl:         ${impl.target}`);

  const tx = await pad.upgradeToAndCall(await impl.getAddress(), "0x");
  await tx.wait();
  console.log(`upgraded in tx    ${tx.hash}`);
  console.log(`pad version:      v${await pad.version()}`);

  // --- post-condition: attribution surface really did not move --------------
  const factoryAfter = await pad.tokenFactory();
  if (factoryAfter.toLowerCase() !== factoryBefore.toLowerCase()) {
    throw new Error(
      `WARNING: tokenFactory moved during the upgrade (${factoryBefore} -> ${factoryAfter}). ` +
        `Every token launched from here on has a different on-chain deployer.`
    );
  }

  d.implementation = impl.target;
  d.tokenCreationCodeHash = tokenCodeHash;
  d.upgrades = [...(d.upgrades ?? []), { impl: impl.target, tx: tx.hash }];
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  console.log(`\nupdated ${file}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
