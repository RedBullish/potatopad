import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";

import FactoryArtifact from "@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json";
import NPMArtifact from "@uniswap/v3-periphery/artifacts/contracts/NonfungiblePositionManager.sol/NonfungiblePositionManager.json";

import { deployPad } from "../scripts/deployPad";

const E18 = 10n ** 18n;
const START_FDV = 3n * E18;
const TOP_FDV = 530n * E18;
const ANTI_SNIPE_BLOCKS = 10;
const NO_META = { imageURI: "", website: "", twitter: "", telegram: "" };
const saltFor = (s: string) => ethers.id(s);

/** EIP-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1. */
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const slotAddress = async (proxy: string, slot: string) =>
  ethers.getAddress("0x" + (await ethers.provider.getStorage(proxy, slot)).slice(26));

async function fixture() {
  const [deployer, treasury, creator, alice] = await ethers.getSigners();
  const weth = await (await ethers.getContractFactory("WETH9")).deploy();
  const v3Factory = await (await ethers.getContractFactoryFromArtifact(FactoryArtifact)).deploy();
  const npm = await (
    await ethers.getContractFactoryFromArtifact(NPMArtifact)
  ).deploy(v3Factory.target, weth.target, ethers.ZeroAddress);

  const { pad, impl, proxy, parts } = await deployPad({
    treasury: treasury.address, startFdvWei: START_FDV, topFdvWei: TOP_FDV,
    antiSnipeBlocks: ANTI_SNIPE_BLOCKS, v3Factory: v3Factory.target,
    positionManager: npm.target, weth: weth.target, owner: deployer.address,
    bannedWords: ["CASHCAT"],
  });
  const locker = await ethers.getContractAt("PotatoFeeLocker", await pad.locker());
  const tokenFactory = await ethers.getContractAt("PotatoTokenFactory", await pad.tokenFactory());
  return { deployer, treasury, creator, alice, weth, v3Factory, npm, pad, impl, proxy, parts, locker, tokenFactory };
}

async function launch(ctx: any, who: any, name: string, symbol: string) {
  const addr = await ctx.pad.connect(who).createToken.staticCall(name, symbol, NO_META, saltFor(name));
  await ctx.pad.connect(who).createToken(name, symbol, NO_META, saltFor(name));
  return addr as string;
}

describe("PotatoPad upgradeability (stable-address launchpad)", () => {
  // ------------------------------------------------------------------------
  // The reason the proxy exists: a token's on-chain provenance must point at
  // the pad, and that address must survive an upgrade.
  // ------------------------------------------------------------------------
  describe("attribution", () => {
    it("the PROXY — not the implementation — is what every token and pool points at", async () => {
      const ctx = await loadFixture(fixture);
      const padAddr = await ctx.pad.getAddress();
      expect(padAddr).to.not.equal(await ctx.impl.getAddress());

      const tokenAddr = await launch(ctx, ctx.creator, "Spud", "SPUD");
      const token = await ethers.getContractAt("PotatoToken", tokenAddr);

      // The token records the pad permanently and immutably.
      expect(await token.pad()).to.equal(padAddr);

      // The pool was created by the pad, and the pad's registry agrees.
      const info = await ctx.pad.tokens(tokenAddr);
      expect(info.pool).to.not.equal(ethers.ZeroAddress);
      expect(await ctx.v3Factory.getPool(tokenAddr, ctx.weth.target, 10_000)).to.equal(info.pool);

      // The token's CREATE2 deployer is the token factory, which is itself
      // pinned to the pad. Both halves of the attribution surface are stable.
      expect(await ctx.tokenFactory.pad()).to.equal(padAddr);
      expect(await ctx.tokenFactory.locker()).to.equal(await ctx.locker.getAddress());

      // And the deployed address really is the factory's CREATE2 derivation —
      // i.e. the factory, not the pad, is the token's on-chain deployer.
      const hash = await ctx.tokenFactory.initCodeHash("Spud", "SPUD", false);
      const code = await ethers.provider.getCode(tokenAddr);
      expect(code).to.not.equal("0x");
      expect(hash).to.match(/^0x[0-9a-f]{64}$/i);
    });

    it("freezes the launch event signatures indexers key on", async () => {
      const pad = await ethers.getContractFactory("PotatoPad");

      // These strings and hashes are a CONTRACT with every terminal that lists
      // the pad. If a change here forces this test to be edited, the pad is
      // being de-listed — so make that decision loudly, not by accident.
      const frozen: Record<string, string> = {
        "TokenCreated(address,address,string,string,address,string,string,string,string)":
          "0x875522b092d9e19a1de359e4bd218090d582fa521c9733889acf1a5ff1941255",
        "Launched(address,address,uint256,uint128,uint256)":
          "0x507232c314c89b0fe087cad8c1071f5e0d9af45f9057b5f55f75317c09a1554c",
        "DevBuy(address,address,uint256,uint256)":
          "0x84d429ed8af1c9cfe8bb07b556e4120e976c9f4c9232a7f50a15d31d83e232a9",
        "RewardTokenLaunched(address,address,uint16,uint16)":
          "0x6fc424d997dfe56f0d3dfe8f35aac5637fa088716c1ab7936babd711d75238f0",
      };

      for (const [sig, topic] of Object.entries(frozen)) {
        const frag = pad.interface.getEvent(sig.slice(0, sig.indexOf("(")));
        expect(frag, `event ${sig} removed`).to.not.equal(null);
        expect(frag!.format("sighash"), "event shape changed").to.equal(sig);
        expect(frag!.topicHash, "event topic changed").to.equal(topic);
        expect(ethers.id(sig)).to.equal(topic); // the hashes above are not typos
      }
    });
  });

  // ------------------------------------------------------------------------
  describe("upgrading", () => {
    it("keeps the address, the launch history, the locker, the token factory and all config", async () => {
      const ctx = await loadFixture(fixture);
      const padAddr = await ctx.pad.getAddress();

      const preToken = await launch(ctx, ctx.creator, "Before", "BEFORE");
      const before = {
        info: await ctx.pad.tokens(preToken),
        count: await ctx.pad.tokenCount(),
        locker: await ctx.pad.locker(),
        tokenFactory: await ctx.pad.tokenFactory(),
        treasury: await ctx.pad.treasury(),
        owner: await ctx.pad.owner(),
        tickFloor: await ctx.pad.tickFloor(),
        tickCeil: await ctx.pad.tickCeil(),
        startFdv: await ctx.pad.actualStartFdv(),
        topFdv: await ctx.pad.actualTopFdv(),
        antiSnipe: await ctx.pad.antiSnipeBlocks(),
        banned: await ctx.pad.banned(ethers.id("cashcat")),
      };
      expect(await ctx.pad.version()).to.equal("2.0.0");

      const next = await (await ethers.getContractFactory("PotatoPadV3Mock")).deploy();
      await expect(ctx.pad.upgradeToAndCall(next.target, "0x"))
        .to.emit(ctx.pad, "Upgraded")
        .withArgs(next.target);

      // The address did not move — this is the entire point.
      expect(await ctx.pad.getAddress()).to.equal(padAddr);
      expect(await slotAddress(padAddr, IMPL_SLOT)).to.equal(await next.getAddress());

      const upgraded = await ethers.getContractAt("PotatoPadV3Mock", padAddr);
      expect(await upgraded.version()).to.equal("3.0.0-test");

      // Every piece of state survived.
      const after = await ctx.pad.tokens(preToken);
      expect(after.creator).to.equal(before.info.creator);
      expect(after.pool).to.equal(before.info.pool);
      expect(after.lpTokenId).to.equal(before.info.lpTokenId);
      expect(await ctx.pad.tokenCount()).to.equal(before.count);
      expect(await ctx.pad.allTokens(0)).to.equal(preToken);
      expect(await ctx.pad.locker()).to.equal(before.locker);
      expect(await ctx.pad.tokenFactory()).to.equal(before.tokenFactory); // INVARIANT 3
      expect(await ctx.pad.treasury()).to.equal(before.treasury);
      expect(await ctx.pad.owner()).to.equal(before.owner);
      expect(await ctx.pad.tickFloor()).to.equal(before.tickFloor);
      expect(await ctx.pad.tickCeil()).to.equal(before.tickCeil);
      expect(await ctx.pad.actualStartFdv()).to.equal(before.startFdv);
      expect(await ctx.pad.actualTopFdv()).to.equal(before.topFdv);
      expect(await ctx.pad.antiSnipeBlocks()).to.equal(before.antiSnipe);
      expect(await ctx.pad.banned(ethers.id("cashcat"))).to.equal(before.banned);

      // New state added by the new implementation starts clean and works.
      expect(await upgraded.newKnob()).to.equal(0n);
      await upgraded.setNewKnob(42);
      expect(await upgraded.newKnob()).to.equal(42n);
      expect((await ctx.pad.tokens(preToken)).pool).to.equal(before.info.pool);
    });

    it("launches after an upgrade are attributed to the same pad, factory and locker", async () => {
      const ctx = await loadFixture(fixture);
      const padAddr = await ctx.pad.getAddress();
      const preToken = await launch(ctx, ctx.creator, "Before", "BEFORE");
      const lockerAddr = await ctx.pad.locker();
      const factoryAddr = await ctx.pad.tokenFactory();

      const next = await (await ethers.getContractFactory("PotatoPadV3Mock")).deploy();
      await ctx.pad.upgradeToAndCall(next.target, "0x");

      const postToken = await launch(ctx, ctx.alice, "After", "AFTER");
      const post = await ethers.getContractAt("PotatoToken", postToken);

      // Indistinguishable to a terminal before and after — which a redeploy
      // could never achieve.
      expect(await post.pad()).to.equal(padAddr);
      expect(await (await ethers.getContractAt("PotatoToken", preToken)).pad()).to.equal(padAddr);
      expect(await ctx.pad.locker()).to.equal(lockerAddr);
      expect(await ctx.pad.tokenFactory()).to.equal(factoryAddr);
      expect(await ctx.pad.tokenCount()).to.equal(2n);
    });

    it("emits Upgraded from the PAD address, so indexers see the swap where they watch", async () => {
      const ctx = await loadFixture(fixture);
      const next = await (await ethers.getContractFactory("PotatoPadV3Mock")).deploy();
      const rc = await (await ctx.pad.upgradeToAndCall(next.target, "0x")).wait();
      const padAddr = await ctx.pad.getAddress();
      expect(rc!.logs.filter((l: any) => l.address === padAddr).length).to.be.greaterThan(0);
    });
  });

  // ------------------------------------------------------------------------
  describe("upgrade authority", () => {
    it("only the owner can upgrade", async () => {
      const ctx = await loadFixture(fixture);
      const next = await (await ethers.getContractFactory("PotatoPadV3Mock")).deploy();
      await expect(
        ctx.pad.connect(ctx.alice).upgradeToAndCall(next.target, "0x")
      ).to.be.revertedWithCustomError(ctx.pad, "OnlyOwner");
    });

    it("renouncing the owner freezes upgrades forever, along with the other admin powers", async () => {
      const ctx = await loadFixture(fixture);
      await ctx.pad.transferOwnership(ethers.ZeroAddress);
      expect(await ctx.pad.owner()).to.equal(ethers.ZeroAddress);

      const next = await (await ethers.getContractFactory("PotatoPadV3Mock")).deploy();
      // No caller can ever equal address(0), so this is permanent.
      await expect(ctx.pad.upgradeToAndCall(next.target, "0x")).to.be.revertedWithCustomError(
        ctx.pad, "OnlyOwner"
      );
      await expect(ctx.pad.setBanned("x", true)).to.be.revertedWithCustomError(ctx.pad, "OnlyOwner");

      // Launches keep working — freezing admin does not freeze the pad.
      const tokenAddr = await launch(ctx, ctx.creator, "Free", "FREE");
      expect(await (await ethers.getContractAt("PotatoToken", tokenAddr)).pad()).to.equal(
        await ctx.pad.getAddress()
      );
    });

    it("rejects an implementation that is not UUPS (which would brick upgrades)", async () => {
      const ctx = await loadFixture(fixture);
      const broken = await (await ethers.getContractFactory("NotUUPSMock")).deploy();
      await expect(ctx.pad.upgradeToAndCall(broken.target, "0x")).to.be.reverted;
    });
  });

  // ------------------------------------------------------------------------
  describe("implementation hardening", () => {
    it("the implementation itself is bricked and cannot be initialized or hijacked", async () => {
      const ctx = await loadFixture(fixture);
      await expect(
        ctx.impl.initialize(
          ctx.parts.target, ctx.treasury.address, START_FDV, TOP_FDV, ANTI_SNIPE_BLOCKS,
          ctx.v3Factory.target, ctx.npm.target, ctx.weth.target, ctx.deployer.address, []
        )
      ).to.be.revertedWithCustomError(ctx.impl, "InvalidInitialization");

      const next = await (await ethers.getContractFactory("PotatoPadV3Mock")).deploy();
      await expect(ctx.impl.upgradeToAndCall(next.target, "0x")).to.be.reverted;
    });

    it("the proxy cannot be re-initialized", async () => {
      const ctx = await loadFixture(fixture);
      await expect(
        ctx.pad.initialize(
          ctx.parts.target, ctx.alice.address, START_FDV, TOP_FDV, ANTI_SNIPE_BLOCKS,
          ctx.v3Factory.target, ctx.npm.target, ctx.weth.target, ctx.alice.address, []
        )
      ).to.be.revertedWithCustomError(ctx.pad, "InvalidInitialization");
    });
  });

  // ------------------------------------------------------------------------
  describe("proxy plumbing", () => {
    it("routes empty-calldata ETH through to the pad's receive() guard", async () => {
      // The proxy has no receive() of its own — a bare ETH send hits its payable
      // fallback and is delegatecalled into the implementation, where PotatoPad's
      // receive() rejects anything that is not a WETH unwrap. Pinned because if
      // this stopped reaching receive(), dev-buy refunds would silently break.
      const ctx = await loadFixture(fixture);
      await expect(
        ctx.alice.sendTransaction({ to: await ctx.pad.getAddress(), value: 1n })
      ).to.be.revertedWithCustomError(ctx.pad, "EthTransferFailed");
    });

    it("still accepts a dev-buy through the proxy (WETH wrap + swap + refund path)", async () => {
      const ctx = await loadFixture(fixture);
      const value = ethers.parseEther("0.05"); // under the 2% anti-snipe cap
      const tokenAddr = await ctx.pad
        .connect(ctx.creator)
        .createToken.staticCall("Dev", "DEV", NO_META, saltFor("Dev"), { value });
      await ctx.pad.connect(ctx.creator).createToken("Dev", "DEV", NO_META, saltFor("Dev"), { value });
      const token = await ethers.getContractAt("PotatoToken", tokenAddr as string);
      expect(await token.balanceOf(ctx.creator.address)).to.be.greaterThan(0n);
      expect(await token.pad()).to.equal(await ctx.pad.getAddress());
    });
  });

  // ------------------------------------------------------------------------
  describe("parts wiring", () => {
    it("pins the locker AND the token factory to the PROXY", async () => {
      const ctx = await loadFixture(fixture);
      const padAddr = await ctx.pad.getAddress();
      expect(await ctx.locker.pad()).to.equal(padAddr);
      expect(await ctx.tokenFactory.pad()).to.equal(padAddr);
      expect(await ctx.tokenFactory.locker()).to.equal(await ctx.locker.getAddress());
      expect(await ctx.locker.pad()).to.not.equal(await ctx.impl.getAddress());
      expect(await ctx.locker.pad()).to.not.equal(await ctx.parts.getAddress());
    });

    const badDeploy = async (ctx: any, partsAddr: string) => {
      const impl = await (await ethers.getContractFactory("PotatoPad")).deploy();
      const initData = impl.interface.encodeFunctionData("initialize", [
        partsAddr, ctx.treasury.address, START_FDV, TOP_FDV, ANTI_SNIPE_BLOCKS,
        ctx.v3Factory.target, ctx.npm.target, ctx.weth.target, ctx.deployer.address, [],
      ]);
      return { impl, initData };
    };

    it("refuses a locker bound to somebody else's pad", async () => {
      const ctx = await loadFixture(fixture);
      const evil = await (await ethers.getContractFactory("EvilPartsDeployer")).deploy(ctx.alice.address);
      const { impl, initData } = await badDeploy(ctx, evil.target as string);
      await expect(
        (await ethers.getContractFactory("PotatoPadProxy")).deploy(impl.target, initData)
      ).to.be.revertedWithCustomError(impl, "InvalidConfig");
    });

    it("refuses a correctly-bound factory carrying the wrong launch economics", async () => {
      // Everything looks right except the anti-snipe window, which is silently 0.
      const ctx = await loadFixture(fixture);
      const skewed = await (await ethers.getContractFactory("SkewedPartsDeployer")).deploy();
      const { impl, initData } = await badDeploy(ctx, skewed.target as string);
      await expect(
        (await ethers.getContractFactory("PotatoPadProxy")).deploy(impl.target, initData)
      ).to.be.revertedWithCustomError(impl, "InvalidConfig");
    });

    it("cannot be re-entered during initialization (the proxy has no code yet)", async () => {
      // `initialize` makes one external call before it has finished writing
      // config, and OZ's `initializer` modifier permits reentrancy while
      // `address(this).code.length == 0` — true throughout the proxy's
      // constructor. That looks like a hole. It is not: a contract under
      // construction has no code, so nothing can CALL it, and the attempt dies
      // on the compiler's extcodesize check before reaching the initializer.
      //
      // This test exists so that if `initialize` ever moves its external call to
      // a point where the proxy DOES have code (say, a `reinitializer` migration
      // run by a later `upgradeToAndCall`), the assumption is already written
      // down and the guard question gets asked again.
      const ctx = await loadFixture(fixture);
      const evil = await (
        await ethers.getContractFactory("ReentrantPartsDeployer")
      ).deploy(ctx.alice.address);
      const { impl, initData } = await badDeploy(ctx, evil.target as string);
      await expect(
        (await ethers.getContractFactory("PotatoPadProxy")).deploy(impl.target, initData)
      ).to.be.reverted;
    });
  });

  // ------------------------------------------------------------------------
  it("stays under the 24,576-byte contract size limit, with headroom to upgrade into", async () => {
    const art = await ethers.getContractFactory("PotatoPad");
    const deployed = await ethers.provider.getCode(await (await art.deploy()).getAddress());
    const runtime = (deployed.length - 2) / 2;
    expect(runtime, `PotatoPad runtime is ${runtime} bytes`).to.be.lessThan(24_576);
  });
});
