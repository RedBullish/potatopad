# Upgradeability — one pad address, forever

## The problem

Terminals and launchpad listings attribute a token to a pad by **who created it
on-chain**. On PotatoPad that was the pad itself, so every time the pad was
redeployed to ship new logic, three things broke at once:

1. **Attribution reset.** Tokens launched on the old pad point at the old pad
   forever. New launches look like they came from an unrelated contract.
2. **Fees fragmented.** The pad created its own `PotatoFeeLocker` in its
   constructor, so a redeploy produced a *new* locker. Creator fees for older
   tokens stayed claimable only from the older one.
3. **The frontend grew a scar.** `web/lib/config.ts` has to carry a hand-tuned
   `legacyPads` list — each entry with its own `startBlock`/`endBlock` window —
   purely so old tokens keep rendering.

The fix is standard, and it is what the Coinbarrel launcher factories on the same
chain already do: put the pad behind an **ERC-1967 / UUPS proxy**. The proxy is
the pad address; implementations behind it are replaceable. Upgrading the logic
does not move the address, so none of the above happens again.

## Shape

```
        callers, indexers, terminals
                    |
                    v
        PotatoPadProxy   <-- THE pad address. Never changes.
         (ERC1967Proxy)       Creates every pool. Emits every launch event.
                    |
                    | delegatecall
                    v
        PotatoPad (implementation)   <-- replaceable
                    |
                    | both created once at initialize(), pinned to the PROXY
        +-----------+-----------+
        v                       v
  PotatoFeeLocker        PotatoTokenFactory
  NOT upgradeable.       CREATE2-deploys every token.
  One, forever.          The token's on-chain "created by".
```

- `PotatoPadProxy` — a bare, unmodified `ERC1967Proxy` (133 bytes of runtime),
  subclassed only so explorers show a meaningful name. No extra storage, no extra
  logic, no admin functions. Nothing at the permanent address can ever change.
- `PotatoPad` — now `Initializable + UUPSUpgradeable`. Its former `immutable`s
  live in proxy storage and are set by `initialize()`.
- `PotatoPadParts` — a stateless helper that creates the locker and the token
  factory. See "Why a parts deployer" below.

## The four invariants

These must hold for **every** future implementation. Breaking any of them
silently de-lists the pad, which is worse than an obvious failure.

1. **Event signatures never change.** `TokenCreated`, `Launched`, `DevBuy` and
   `RewardTokenLaunched` are matched by topic hash by every indexer. Pinned in
   `test/upgrade.test.ts` and re-checked by `scripts/upgrade.ts` before it
   deploys anything.
2. **`TOTAL_SUPPLY`, `MAX_WALLET` and the token creation code never change.**
   They feed the CREATE2 init-code hash, so changing them moves every future
   token address off the derivation off-chain tooling reproduces, and breaks
   bytecode fingerprinting. *This also pins the compiler settings* — solc
   version, optimizer runs and `viaIR` all change the emitted creation code.
3. **`tokenFactory` never changes.** This one is specific to this codebase and
   easy to miss: tokens are CREATE2-deployed by `PotatoTokenFactory`, not by the
   pad, so *that* address is the token's explorer "created by". The proxy pins
   the pool creator, the event emitter and each token's `pad` field — but not
   this. Repointing the factory moves attribution even though the pad address
   stayed put. It is set once in `initialize`, deliberately has no setter, and
   `scripts/upgrade.ts` asserts it is unchanged both before and after an upgrade.
4. **Storage is append-only.** Never reorder, retype or delete a slot. Add new
   state at the end and shrink `__gap` by the same number of slots.

## Trust boundary

`_authorizeUpgrade` is gated on the same `owner` as the rest of the admin
surface, so an upgrade is a **forward-looking power only**.

It **cannot** reach:

- **Already-launched tokens.** Ownerless, immutable `pad`, and their one-shot
  hooks are already spent.
- **Locked LP principal.** `PotatoFeeLocker` is a plain, non-upgradeable contract
  with no exit path. The permanent lock, the fee split and the token-side burn
  can never be upgraded away.

It **can** change future launch economics, mass-redirect **future** creator fees
on past launches, and stop new launches.

**Renouncing `owner` to `address(0)` freezes the blacklist, the fee redirect and
upgradeability together** — the pad becomes fully immutable, permanently, in one
irreversible transaction. That is the "we're done shipping" switch.

Recommended before mainnet: set `owner` to a timelock or multisig rather than an
EOA, so an implementation swap is visible before it lands, and verify every
implementation on Sourcify.

## Why a parts deployer

Both children must be created **during** `initialize()`, so their immutable `pad`
is the proxy and one locker plus one token factory serve the pad across every
upgrade. But `initialize()` is runtime code, so `new PotatoFeeLocker(...)` and
`new PotatoTokenFactory(...)` inside it drag both contracts' creation code into
the pad's own runtime. The token factory alone carries the creation bytecode of
two token types — which is exactly why it was split out of the pad in the first
place. Folding it back in would undo that and blow the 24,576-byte limit.

(When these were created in the pad's *constructor*, that code lived in creation
bytecode and never reached runtime. Going upgradeable is what moved it.)

`PotatoPadParts` holds that creation code instead. It is stateless, ownerless and
permissionless, and `initialize()` re-reads every field off both returned
contracts — `pad`, `positionManager`, `weth`, `treasury`, `locker`, `totalSupply`,
`maxWallet`, `antiSnipeBlocks` — and reverts unless all of them match what it just
committed to storage.

Be precise about what that buys: it catches **wiring mistakes** and forces a
hostile deployer to at least present correct wiring. It does **not** make a
hostile deployer safe — a contract that reports the right values while behaving
arbitrarily would still be adopted. `PotatoPadParts` is a deploy-time trusted
input, exactly like the position manager and WETH addresses passed alongside it.

Sizes after the change: `PotatoPad` **18,060 bytes** (6.5 KB headroom),
`PotatoPadParts` 23,493 bytes runtime. Note that adding a *third* token type will
grow `PotatoTokenFactory`, and therefore `PotatoPadParts`, toward the limit — at
which point the parts deployer should be split in two.

## Operations

Deploy (implementation + proxy + locker + token factory, initialized atomically
in a single transaction):

```bash
npx hardhat run scripts/deploy.ts --network <net>
```

`deployments.<network>.json` records `pad` (the proxy — the address everything
else should reference), `implementation`, `partsDeployer`, `locker`,
`tokenFactory` and `tokenCreationCodeHash`.

Upgrade (address unchanged):

```bash
npx hardhat run scripts/upgrade.ts --network <net>
```

It refuses to run unless the signer is the pad owner, the frozen event signatures
still match, `PotatoToken`'s creation code is unchanged, and `tokenFactory`
matches the record — and it re-checks `tokenFactory` again afterwards.

All deployment paths — scripts, demos and tests — route through
`scripts/deployPad.ts` so none of them can accidentally exercise a bare
implementation (bricked by `_disableInitializers`) or an uninitialized proxy.

## Frontend impact

None structural: the frontend already reads a single pad address from
`NEXT_PUBLIC_PAD_ADDRESS_*`. Point it at the proxy.

This does **not** retroactively unify the existing pads — on-chain creator history
cannot be rewritten. Moving to the proxy costs one final attribution reset, and
`legacyPads` keeps stitching the pre-proxy tokens. It is the last time that list
ever needs a new entry.
