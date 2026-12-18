# Changelog

Contract versions and notable keeper changes, newest first. Dates are when the change reached the Stellar testnet.
Deployed vaults are never upgraded: each vault version comes with its own factory, and older vaults keep their own
rules (see [DEPLOYMENTS.md](DEPLOYMENTS.md)).

## Contracts

### Filler 3 redeployed — 18 December 2026

- The filler (same source, version 3) was redeployed from the attested file of release v0.1.0: `CDNRQ6OE4ESRTA4EYYF2JEUPOTPFET4WYRMVEDZLBITW5H57LRFKHXFR`.
  The earlier filler `CA4QUID65J4PINAJSYTQ7O4GUO2WDKVAMDPCOOEAFOTR6GWLXYGS4A7X` could not be traced to a commit; it is retired in
  `docs/deployments.json` and stays on chain for a rollback. Nothing else on chain changed: vaults take the filler as
  an argument of `fill_via`.

### Vault 14 — 27 November 2026 (current)

- `forget` refuses a token that an open order buys (`TokenAwaited`, error 34), so the 12-token list can no longer be
  overfilled and every order still has a place for its output.
- New read `awaited(token)`: the number of open orders that buy a token.
- Factory `CBGQQWKM4TM5QFRCEJPBLSMXGRWOXUBJQUQ2FKDRBEJZYGV37MM4SB5L`, on Iora's own Blend v2 pool with Circle's testnet
  USDC. soroban-sdk 30.0.0.

### Mover and USDC exchange — 27 November 2026

- `contracts/mover`: moves a whole vault (balances and open orders) to the owner's vault in a newer factory, in one
  transaction and one signature. A second entry point moves a vault of the earlier two-vault design (28 November).
- `contracts/usdc-exchange` (testnet only): swaps Blend's old test USDC 1:1 for Circle's testnet USDC, with a
  per-wallet cap.

### Blend oracle adapter — 26 November 2026

- `contracts/blend-oracle`: a SEP-40 price feed over Reflector for Iora's own testnet Blend pool. See
  [Oracle and price band](protocol/oracle-and-price-band.md).

### Vault 13 and filler 3 — 24 November 2026

- `fill_via`: an order can be filled through any trading venue via the stateless filler contract, which runs a route of
  plain contract calls (one pool, several pools, or through an intermediate token). The vault counts what comes back.
- The filler also offers `swap_from`, the app's market swap from a wallet with a signed minimum.

### Vault 12 — 24 November 2026

- No latest expiry: an order stays open until it fills or is cancelled (before, at most a year).

### Vault 11 — 24 November 2026

- Scheduled orders (DCA): `place_dca`, one part reserved at a time, schedule enforced by the vault, optional oracle
  band.

### Vault 10 — 23 November 2026

- Fills without a pool: `take` (a payer pays the bought token in directly) and `cross` (two vaults fill each other).

### Factory 9 — 22 November 2026

- The vault list's buckets became chains with no cap, so a bucket cannot be filled to stop owners from opening a vault.

### Batch — 22 November 2026

- `contracts/batch`: `fill_many` calls the vaults' open `execute` for a list of fills in one transaction; a fill that
  fails is undone on its own and the others go through. It holds no funds, keeps no state and has no privileges. The
  keeper sends fills that are ready at the same time through it, up to 5 per transaction.

### Vault 8 — 17 November 2026

- **One multi-asset vault per owner** instead of a buy vault and a sell vault per pair.
- Orders only between tokens on the factory's allowed list (protection against fake-token orders).
- A fill may route through one intermediate token (`via`).
- The rounding buffer applies only to assets held on Blend.
- "Buy, then sell" opens its reverse order inside the same vault.

### Versions 2–7 — 25 October to 17 November 2026

- The earlier two-vault design (`contracts/order-vault`, `contracts/vault-factory`): one vault for buying and one for
  selling, deployed per pair. The fill fee out of the surplus dates from version 5. These vaults still work for the
  people who opened them, and the mover can move them to the current design.

### Toolchain — 27 November 2026

- soroban-sdk 23.5.3 → 29.0.1 → 30.0.0 (API changes only). The filler deployed on 24 November was built before this
  change, which is why its on-chain hash differs from a build of this repository.

## Keeper (`keeper/`)

### 7 December 2026

- Standby keeper mode: a second keeper with its own key, run elsewhere, fills only what has stayed fillable for about
  a minute. Fills lost to another keeper are recognised instead of counted as failures. Written and tested; not
  running yet.
- A sent transaction is found by its real hash after a lost RPC answer.
- Factory storage upkeep is held to its own fee cap and the hourly budget.

### 3 December 2026

- Exchange prices (Coinbase, Kraken, Bitstamp, OKX, Binance) became the price band's first reference, checked against
  the oracle; a pair closes when they are more than 10% apart.
- The band became one-sided: 3% on the owner's worse side (was 5%), up to 20% on the better side.

### 28 November 2026

- A fill the Blend pool's cash cannot cover waits for cash instead of failing.
- The keeper signs no transaction that carries authorization entries.
- The oracle band fails closed: with no reliable reference the pair gets no fills.
- Storage upkeep is prepared in the background; the watchdog counts only main-loop progress.

### 27 November 2026

- Faster fills: ledger stream, a fast path on order events, reads over several RPC servers, prepared routes, each
  transaction sent to every RPC server at once.
- Minimum output on every leg of a filler route (slippage protection).
- Storage upkeep has its own fee cap.

### 26 November 2026

- Single-instance lock, fee budgets, RPC back-off and rate-limit handling, heartbeat, bounded crossing work,
  adaptive scan interval.

## Repository

### 7 December 2026

- Docs (`docs/`), CI on every change, release workflow with build provenance attestations, pinned toolchain.
- The website and app (`web/`) joined this repository with their history.
- The keeper, the testnet bots, the testnet addresses, the brand files and the deploy and trial scripts joined
  this repository with their history: the whole project is now open.
