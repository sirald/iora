# Iora

**Interest On Resting Assets: limit orders that earn while they wait.**

**[Live app (testnet)](https://iorafi.com/app.html)** · [Website](https://iorafi.com) · [All docs](docs/README.md)

- **Use it:** [Getting started](docs/guides/getting-started.md) · [Placing orders](docs/guides/orders.md) ·
  [The vault](docs/guides/vault.md) · [FAQ](docs/guides/faq.md)
- **How it works:** [Architecture](docs/ARCHITECTURE.md) · [Trading mechanics](docs/protocol/trading-mechanics.md) ·
  [Oracle and price band](docs/protocol/oracle-and-price-band.md) · [Deployments](docs/DEPLOYMENTS.md) ·
  [Changelog](docs/CHANGELOG.md)
- **Safety:** [Security](docs/SECURITY.md) · [Failure modes](docs/FAILURE-MODES.md) ·
  [Incident response](docs/INCIDENT-RESPONSE.md)

Iora is a non-custodial limit order app on Stellar (Soroban). You place a limit order as you would on an exchange. Until
the order fills, the funds behind it are supplied to a [Blend](https://blend.capital) lending pool and earn interest
(for assets the pool supports). When the price reaches your limit, your vault takes the funds out of Blend, swaps them
and keeps the result, all in one transaction. Iora's keeper compares the routes it knows and takes the one that returns the most; the contract itself
guarantees only your limit.

> **Status:** testnet beta, invite-only. The contracts have not been independently audited. Do not use real funds.

## Why

A limit order leaves your money idle until the price comes to you, which can take days or weeks. Iora keeps that money
supplied to a lending pool, so it earns interest until the moment it is spent. If the price never comes, you cancel
and withdraw, with the interest it earned.

## How it works

1. **Open a vault.** The factory deploys a vault contract for your wallet. One vault per owner; only the owner can
   deposit, withdraw, place or cancel orders. There is no shared Iora contract that holds user funds.
2. **Deposit.** Any supported asset. If the lending pool has a market for it, it is supplied there at once and starts
   earning; otherwise it waits in the vault.
3. **Place an order.** "Sell this token, buy that one, at this price or better." The amount is reserved for the order
   and keeps earning if it was earning before. An order stays open until it fills or the owner cancels it.
4. **A keeper fills it.** A keeper is a bot that watches open orders and sends the fill when the market can meet the
   limit. Anyone may run one, but a keeper cannot move the funds itself: it can only ask the vault to fill the order
   and suggest the route. In that single transaction the vault takes the amount out of the lending pool (if it was
   there), swaps it, checks that what came back meets the limit and keeps the result in the vault (or sends it to the
   owner's wallet, if the owner chose that). The keeper's small fill fee can only come from what is above the limit,
   never from the amount the limit promises. If the swap would bring back less than the limit promises, the fill fails
   as a whole: the funds stay in the vault and the order stays open for a later fill.

An order can be filled in four ways, and the same rules hold for each:

| Function | Where the bought token comes from |
|---|---|
| `fill_via` | A filler contract sells the amount along a route the caller gives it: one pool, several pools of several trading venues at once, or two steps through an intermediate token |
| `cross` | An opposite order in another Iora vault. The two orders pay each other; no pool is involved |
| `take` | A payer who sends the bought token straight into the vault |
| `execute` | The vault's built-in route: a swap through the router it was created with, directly or through one intermediate token |

What the contract enforces on every fill:

- **The owner's price is the floor.** The vault computes the minimum output from the limit price and checks the amount
  it actually received. If it is less, the whole fill is undone.
- **The caller cannot redirect funds.** Whoever fills an order chooses the order, the fill amount, where the fill comes
  from and the address that receives the fill fee. The tokens, the recipient and the limit were fixed when the owner
  signed the order.
- **A filler is trusted with nothing.** The most it ever holds is the amount being filled, inside one transaction.
- **The fill fee comes from the surplus.** The vault pays the executor at most a fixed cap per fill, and only out of
  output above the owner's limit. At exactly the limit the fee is zero. This does not cap what a filler can gain: it
  can fill exactly at the limit and keep the price improvement itself (see [Security](#security)). Passing price
  improvement on to the owner is keeper behaviour, not a contract guarantee.
- **Only allowed tokens.** Orders may only use tokens on the factory's allowed list, so nobody can be tricked into
  signing an order that buys a fake token.

Order types: limit orders in both directions, partial fills with a minimum fill size, scaled orders (several limit
orders across a price range), scheduled orders (DCA, with the schedule enforced by the vault), take profit (a buy that
opens its own sell order when it fills) and stop orders driven by the Blend pool's oracle (in the contract, but
switched off in the app for now).

The app has **Markets**, **Trade** (limit, market, scaled and DCA orders, buy and sell), **Portfolio**,
**Lend & Borrow** (direct Blend positions from your wallet) and **Test funds** pages.

## What is in this repository

Everything Iora runs on testnet is here: the smart contracts, the keeper, the testnet bots, the website and app, the
testnet addresses and the scripts that built, deployed and tested it all. Keys, tokens and invite codes are not: they
live in environment files on the machines that run the code.

| Path | What it is |
|---|---|
| `contracts/vault` | The vault: one multi-asset vault per owner (Rust, Soroban SDK). Version 14 |
| `contracts/factory` | The factory: deploys one vault per owner, pause switch, allowed token list, vault list (one chain per bucket, no cap) |
| `contracts/filler` | The filler: runs a route (a list of plain contract calls) for a vault's `fill_via`, or for a wallet's market swap. No owner, no settings, no storage |
| `contracts/mover` | Moves a whole vault (balances and open orders) to the owner's vault of a newer factory in one transaction. No state, no admin, never holds funds |
| `contracts/usdc-exchange` | Testnet only: swaps Blend's old test USDC 1:1 for Circle's testnet USDC, with a per-wallet cap |
| `contracts/blend-oracle` | A SEP-40 price feed for Iora's testnet Blend pool, backed by the Reflector oracle |
| `contracts/batch` | Several `execute` fills in one transaction. The keeper sends fills that are ready at the same time through it (`testnet/batch.env`) |
| `contracts/order-vault`, `contracts/vault-factory` | Earlier two-vault design. Still deployed on testnet; not used for new vaults |
| `keeper/` | The keeper (Node.js): scans every vault, compares routes across the venues it knows, crosses opposite orders, fills, extends storage TTL. Tests in `keeper/test/` |
| `keeper/monitor/` | Heartbeat check (systemd timer) that alarms when the keeper stops or stalls |
| `scripts/price-bot/` | Testnet bot that keeps the pools of Iora's own test coins (iBTC, iETH, …) at the Reflector price |
| `scripts/blend-borrower/` | Testnet bot that borrows from Iora's Blend pool so supplied funds earn a realistic rate |
| `scripts/monitor/` | Checks the bots and the faucet, and alarms on Telegram |
| `scripts/deploy-*.sh`, `scripts/create-*.sh` | How each contract version, the Blend pool, the test coins and the reference pool were deployed |
| `scripts/trial-*.sh` | Trials of the deployed contracts on testnet (crosses, scheduled orders, venue routes, batch) |
| `scripts/server.sh` | Sets up and updates the keeper and bots on a Linux server (the server address is read from a local file that is not in the repository) |
| `scripts/test.sh` | Builds every contract and runs the contract tests |
| `testnet/` | The public testnet addresses the scripts, the keeper and the site read (`*.env`; no secrets) |
| `web/` | The website and app at iorafi.com (Vite) and its serverless functions; see [web/README.md](web/README.md) |
| `brand/` | Logo and wordmark files |
| `iora.sh` | Starts the keeper and the website together on one machine |
| `docs/` | User guides, protocol pages, threat model, deployments, changelog, failure modes, incident response ([index](docs/README.md)) |
| `.github/workflows/` | CI (build and tests on every change) and release (wasm with sha-256 and build attestation, from version tags) |
| `rust-toolchain.toml` | The compiler version the deployed wasm was built with |

## Testnet deployment

The wasm running on chain matches a build of this repository for the vault, factory, mover and the testnet helpers;
[docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md) lists every hash, the one exception (the filler) and how to check it
yourself.

| Contract | Address |
|---|---|
| Vault factory (vault version 14, Circle USDC) | `CBGQQWKM4TM5QFRCEJPBLSMXGRWOXUBJQUQ2FKDRBEJZYGV37MM4SB5L` |
| Vault code hash the factory deploys | `d5932d9b33db89a9035abcd80f29e14ca12d724d241fc02263ee81b122e69b1c` |
| Filler (version 3) | `CA4QUID65J4PINAJSYTQ7O4GUO2WDKVAMDPCOOEAFOTR6GWLXYGS4A7X` |
| Mover | `CAH2LZA7HE254ND5E6Y5PCXBZMZW3ILAWDYTMLNYCY674TRKEVE6AAZI` |
| Blend pool (Iora's own testnet pool) | `CANUGJL73FGXXDE7BVVUCIPM2ETOO2UARG4B3Q2TJKI4FADWJAMLIKXV` |
| USDC (Circle's testnet USDC) | issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, token `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Trading venues the keeper routes through | Aquarius router `CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD`, Soroswap router `CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD` |

Every address the code reads is in `testnet/`: `factory.env` (the current factory and the vault code hash),
`generations.env` and `old-factories.env` (earlier factories, whose vaults keep working and keep being filled),
`blend-pool.env`, `filler.env`, `mover.env`, `markets.env`, `pairs.env`, `iora-coins.env` and `ref-pool.env`.

## Factory interface

| Function | Caller | What it does |
|---|---|---|
| `create_vault(owner)` | owner | Deploys the owner's vault; one per address. The address is derived from the owner's address |
| `vault_of(owner)` | read | The owner's vault address, if any |
| `vault_count()`, `bucket_count()`, `bucket_of(owner)` | read | Number of vaults, number of buckets (256), the bucket an owner falls in |
| `heads(start, limit)` | read | The non-empty buckets among `start..start+limit` (at most 64 per call), each with its newest owner and vault count |
| `bucket(index, from, limit)` | read | The vaults in one bucket, newest first, at most 40 per call. Each entry carries `prev`; pass it as `from` to read on. A bucket is a chain with no cap, so it cannot be filled to block new vaults |
| `extend_ttl(index, from, limit)` | anyone | Extends the storage lifetime of a bucket's head and up to 40 entries along its chain |
| `is_paused()` | read | Whether new vaults and new orders are paused |
| `is_allowed(token)`, `allowed_tokens()` | read | The tokens orders may use (at most 32) |
| `get_config()`, `get_guardian()` | read | The pool, router, vault code hash and fee caps; the guardian's address |
| `set_paused(bool)`, `set_allowed(token, bool)`, `propose_guardian(addr)` | guardian | A new guardian must call `accept_guardian` |

The factory's pool, router, vault code hash and fee caps are fixed at deployment. Vaults cannot be upgraded.

## Vault interface

| Function | Caller | What it does |
|---|---|---|
| `deposit(token, amount)` | owner | Takes `token` from the owner's wallet. Supplied to Blend at once if the pool has a reserve for it; otherwise it waits in the vault |
| `withdraw(token, amount)` | owner | Withdraws up to the free balance of `token`. The amount 2¹²⁷ − 1 withdraws everything free, including interest accrued after signing |
| `place_order(sell, buy, amount_in, limit_price, min_fill, max_impact_bps, expiry, keep)` → id | owner | Sells `amount_in` of `sell` for `buy`, paying at most `limit_price` per unit bought. `keep`: the output stays in the vault (true) or goes to the owner's wallet (false) |
| `place_stop_order(sell, buy, amount_in, trigger_price, limit_price, min_fill, max_impact_bps, expiry, band_bps, keep)` → id | owner | Fills only while the oracle price is at or past `trigger_price`; `limit_price` still caps the worst price. `band_bps` (50 to 1,000) is how far below the oracle-fair amount a fill may be |
| `place_order_then(sell, buy, amount_in, limit_price, min_fill, max_impact_bps, expiry, then_limit, then_impact_bps, then_duration)` → id | owner | A limit order whose output is placed into a reverse order in the same vault on each fill. The reverse order may not sell below the buy price. If it cannot be opened, the fill still happens |
| `place_dca(sell, buy, part, fills, every, limit_price, max_impact_bps, band_bps, expiry, keep)` → id | owner | A scheduled order: sells `part` every `every` seconds (60 seconds to 28 days), the first part at once. `fills` = 0 runs for as long as the vault covers the next part. Only one part is reserved at a time. With no price limit (`limit_price` at its maximum) an oracle band is required |
| `cancel_order(id)` | owner | Cancels and releases the unfilled amount. (After the time in `expiry`, anyone may make this call; it only frees the amount for the owner) |
| `fill_via(executor, id, fill_amount, filler, route)` → amount_out | anyone | Sends `fill_amount` of the sold token to `filler`, calls its `swap` with `route` and counts what arrived. The order's price impact setting does not apply here |
| `cross(executor, id, fill_amount, other, other_order, other_fill)` → amount_out | anyone | Fills this order against an opposite order in another vault through that vault's `take`. Both limits are checked |
| `take(payer, id, fill_amount, pay_amount, executor)` → amount_out | anyone (payer signs) | `payer` pays `pay_amount` of the bought token into the vault and receives `fill_amount` of the sold token |
| `execute(executor, id, fill_amount, via)` → amount_out | anyone | Fills through the vault's built-in route. `via` is empty for the direct pair, or one allowed token to route through. The order's price impact limit is checked on this route |
| `claim_rewards(reserve_token_ids)` → amount | owner | Sends Blend's BLND rewards to the owner's wallet |
| `forget(token)` | owner | Takes a token the vault no longer holds, and no open order buys, off its list, freeing one of its 12 places |
| `positions()`, `position(token)`, `tokens()` | read | Per token: balance (Blend share plus idle), idle part, reserved, free, principal, and whether it earns on Blend |
| `balance`, `free_balance`, `orderable_balance`, `reserved`, `deposited`, `stats` (each takes `token`); `awaited` (each takes `token`); `get_order`, `get_schedule`, `get_follow_up`, `order_count`, `get_config`, `version` | read | |

In every fill function `executor` is the address that receives the fill fee.

### Filler interface

| Function | Caller | What it does |
|---|---|---|
| `swap(sell, buy, amount, to, route)` → amount_out | anyone (a vault, inside `fill_via`) | Runs `route`, then sends everything it holds of `buy`, and whatever is left of `sell`, to `to` |
| `swap_from(user, sell, buy, amount, min_out, route)` → amount_out | user | The app's market swap: takes `amount` from `user`, runs `route`, sends the result back and fails if it is below `min_out` |
| `version()` | read | 3 |

A route is a list of steps `{ contract, func, args, auths }`. Each step is a plain contract call; `auths` lists the
calls that step may make in the filler's name (for example the token transfer a pool pulls), each allowed once and for
exactly those arguments. A step addressed to the filler itself with `func = sweep` sends its balance of a token to
`to`. The filler holds funds only inside one transaction. It must never be given an allowance (`approve`): it runs
whatever route it is handed.

### Units

- Every token in a vault must use 7 decimals (1 USDC = 10,000,000). A vault holds at most 12 different tokens.
- `limit_price` is the maximum amount of the `sell` token paid for 1 unit of the `buy` token, with 7 decimals. Buying a
  coin at 0.20 USDC per coin: `2000000`. Selling a coin for USDC at `p` USDC per coin: `floor(10¹⁴ / p_units)`.
- Minimum output: `ceil(fill_amount × 10⁷ / limit_price)` units of the `buy` token.
- `max_impact_bps` is 1 to 10,000; 10,000 disables the impact check.
- `expiry` is a Unix timestamp in seconds, any time in the future. The app passes the largest value (2⁶⁴ − 1): the order
  stays open until it fills or is cancelled.
- `min_fill` must be at least one twentieth of `amount_in`, so an order fills in at most 20 pieces. A partial fill may
  not leave a remainder smaller than `min_fill`. A scheduled order always fills one whole part.
- For an asset supplied to Blend, 0.001 of it (10,000 units) cannot be placed into orders and cannot be withdrawn while
  an order selling it is open. It absorbs Blend's rounding so the last piece of an order can always be paid out. Tokens
  that are not on Blend have no such buffer.
- `trigger_price` uses the same unit as `limit_price` and is compared with the Blend pool's oracle price (SEP-40
  `lastprice`, at most 10 minutes old), never with a swap pool's spot price. `limit_price` must be at or beyond the
  trigger by at most 10%. The trigger does not latch.

### Events

| Event | Data |
|---|---|
| `deposited`, `withdrawn` (topic: token) | `amount` |
| `order_placed` (topic: id) | `sell`, `buy`, `amount_in`, `limit_price` |
| `dca_placed` (topic: id) | `fills`, `every`, `part` |
| `order_cancelled` (topic: id) | `remaining` |
| `order_filled` (topic: id) | `amount_in`, `amount_out`, `kept` |
| `exec_fee_paid` (topic: id) | `executor`, `amount` |
| `follow_opened` (topic: id) | `new_order_id`, `amount` |
| `held` (topic: id) | `amount`: the owner's wallet could not receive the output, so it stayed in the vault |
| `rewards_claimed` | `amount` |
| `vault_created` (factory; topic: owner) | `vault`, `bucket` |
| `token_allowed` (factory; topic: token) | `allowed` |
| `pause_changed`, `guardian_proposed`, `guardian_changed` (factory) | `paused`; `guardian` |

### Error codes

| Code | Name | Meaning |
|---|---|---|
| 1 | `InvalidAmount` | Amount is zero or negative, or the minimum fill is larger than the amount or smaller than a twentieth of it |
| 2 | `InsufficientFree` | Not enough free balance |
| 3 | `OrderNotFound` | No order with this id |
| 4 | `OrderNotOpen` | The order is already filled or cancelled |
| 5 | `OrderExpired` | The time given in `expiry` has passed |
| 6 | `FillTooSmall` | The fill is below the minimum fill, or would leave a remainder smaller than it |
| 7 | `FillTooLarge` | The fill is larger than the unfilled amount |
| 8 | `LimitNotMet` | Less arrived than the limit requires |
| 9 | `InvalidPrice` | The limit price is not valid |
| 10 | `PoolShortfall` | Blend returned less than requested |
| 11 | `InvalidExpiry` | `expiry` is not in the future |
| 12 | `BlendFormat` | Unexpected data format from Blend |
| 13 | `ImpactTooHigh` | `execute`: the fill would move the pool price more than allowed |
| 14 | `InvalidImpact` | The price impact limit is outside 1 to 10,000 bps |
| 15 | `Paused` | New orders are paused |
| 16 | `TriggerNotMet` | Stop order: the oracle price has not reached the trigger |
| 18 | `InvalidFollowUp` | Invalid follow-up order settings |
| 19 | `OracleUnavailable` | No oracle price, or it is older than 10 minutes |
| 20 | `PriceDeviation` | The fill would be further below the oracle price than the band allows |
| 21 | `SameToken` | The token sold and the token bought must differ |
| 23 | `BadDecimals` | Every token in the vault must use 7 decimals |
| 24 | `InvalidBand` | `band_bps` must be between 50 and 1,000 |
| 25 | `InvalidFee` | Setup: a fill fee cap cannot be negative |
| 26 | `TooManyTokens` | A vault holds at most 12 different tokens |
| 27 | `TokenNotAllowed` | The token is not on the factory's allowed list |
| 28 | `InvalidPath` | The routing token is the token sold or the token bought |
| 29 | `TokenInUse` | `forget`: the vault still holds the token, or an open order still sells it |
| 30 | `SelfFill` | `take`, `cross`, `fill_via`: a vault cannot pay or fill itself |
| 31 | `TooEarly` | Scheduled order: the next part is not due yet |
| 33 | `InvalidSchedule` | Scheduled order: the interval is outside 60 seconds to 28 days |
| 34 | `TokenAwaited` | `forget`: an open order still buys the token |

## Invariants

1. Whoever fills an order chooses only the order id, the fill amount, where the fill comes from (a route, a filler,
   another vault's order or a payer) and the fee recipient. The tokens, the limit, the amount and where the output
   goes are fixed when the owner signs the order.
2. The output of a fill goes to the owner's vault or the owner's wallet, never anywhere else. The executor's fee is at
   most the cap for the bought token and is taken only from output above the owner's minimum.
3. `amount_out_min = ceil(fill × 10⁷ / limit_price)`. The vault measures what it received instead of trusting the
   router, the filler, the other vault or the payer. The same minimum applies on every route.
4. A fill hands over exactly the amount being filled and nothing else. A filler or another vault acts with no
   authority over the vault beyond that one transfer.
5. If the limit is not met, the price impact limit of the built-in route is exceeded or Blend lacks cash, the whole
   transaction reverts, including the Blend withdrawal.
6. Per token: `balance = Blend share + idle`; `free = balance − reserved − buffer`. Orders and withdrawals are limited to
   `free`, so the same balance cannot back two orders.
7. Fills satisfy `min_fill ≤ fill ≤ remaining`; only the fill that completes an order may be smaller than `min_fill`.
   A scheduled order cannot fill before its part is due, and a fill is always exactly one part.
8. The owner can cancel and withdraw at any time, independently of any keeper (a withdrawal can wait if Blend is short
   on cash). No key can move a vault's funds, and vaults have no upgrade function.
9. The factory guardian can pause new vaults and new orders and edit the allowed token list. Withdrawals,
   cancellations and fills of existing orders keep working, and removing a token does not affect open orders.
10. No fill needs a signature from the owner; the vault authorizes its own transfers, one exact transfer at a time.


## Build and test

Requirements: Rust with the `wasm32v1-none` target, the Stellar CLI and Node.js 20 or newer.

```bash
bash scripts/test.sh               # build the contracts and run the contract tests
(cd keeper && npm ci --ignore-scripts && npm test)   # keeper tests (fake network, no testnet needed)
```

Contract tests use mock Blend, router, oracle and venue contracts with real authorization checks. The `scripts/trial-*.sh`
scripts exercise the deployed contracts on testnet against the real Blend pool and real pools.

## Running the keeper

Filling is permissionless, so anyone can run this keeper (or their own) against the testnet contracts.

```bash
stellar keys generate keeper --network testnet --fund   # a testnet account that pays the network fees
bash keeper/run.sh --once                               # one scan; leave out --once to keep running
```

`keeper/run.sh` reads the key from the Stellar CLI key store and passes it to the keeper in its environment; it is
never written to a file. The keeper reads the contract addresses from `testnet/`. On each ledger it reads the vaults
with open orders, quotes Soroswap, Aquarius, Phoenix and Comet and crosses against opposite orders, checks the price
against its reference ([Oracle and price band](docs/protocol/oracle-and-price-band.md)), simulates the fill and sends it
only if the simulation passes and the surplus covers the network fee. Fees are held to a per-transaction cap and an
hourly budget, and it never signs a transaction that carries authorization entries. More in
[Trading mechanics](docs/protocol/trading-mechanics.md).

Two keepers with the same key would spoil each other's transactions, so the keeper refuses to start a second copy.
A second operator should use their own key. With `KEEPER_ROLE=standby` and `PRIMARY_KEEPER=<the primary's G address>`
a keeper fills only what has stayed fillable for about a minute, as a backup to another.

## Verification so far

| Question | Result |
|---|---|
| Contract tests (7 December 2026) | Vault 41 of 41, factory 10 of 10, filler 6 of 6, mover 19 of 19, oracle adapter 7 of 7, USDC exchange 4 of 4, batch 2 of 2; the earlier design's 69 tests still pass (mock pool, router, oracle and venues). CI runs them on every change |
| Does the code on chain match this repository? | Yes for the vault, factory, mover, oracle adapter and USDC exchange (same sha-256); not yet for the filler ([docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md)) |
| Do the Blend withdrawal, the swap and the re-supply fit in one transaction? | Yes, on testnet with the real pool |
| Fills on testnet | Limit orders, scheduled orders, two orders crossed against each other and fills routed through the filler have all gone through in live transactions |
| A route the vault did not ask for, or one that returns too little | Rejected; a route step can only do what was listed for it (filler tests) |
| A token that is not on the allowed list | Order rejected with error 27; accepted after the guardian added the token |
| A token that is not on Blend | The whole balance could be placed into an order and withdrawn (no buffer) |

Not verified yet: an independent audit, behaviour with mainnet prices and liquidity, and more than one independent
keeper.

## Roadmap

- [x] Testnet prototype: vault and factory contracts, keeper, website, docs and app
- [ ] Testnet beta, invite-only (under way): one vault per user for all of their coins; limit, scaled and scheduled
      orders; fills along the best route the keeper finds
- [ ] Open testnet: no invite; a guide for running your own keeper
- [ ] Independent security audit of the vault, factory and filler contracts, report published
- [ ] Mainnet, only after the audit
- [ ] Later: a lending protocol of Iora's own once liquidity allows, cross-chain orders, limit orders for tokenized stocks
      (the cash behind a buy order earns while it waits; a share itself earns only if a lending pool lists it), more
      pairs, integrations

## Security

This is unaudited software running on testnet. If you find a vulnerability, please report it privately to
hello@iorafi.com with the subject "Security" instead of opening a public issue, and give us time to fix it.
The threat model, with the tests behind each claim, is in [docs/SECURITY.md](docs/SECURITY.md).

The most important known limitation: whoever fills an order can capture the price improvement between the market and
the owner's limit, beyond the capped fee, by choosing the route or by moving a pool inside the same transaction. The
owner never receives less than the limit.

## License

Iora is licensed under the [Apache License, Version 2.0](LICENSE). If you redistribute it, keep the [NOTICE](NOTICE)
file with it. The license gives no right to use the Iora name or logo (brand/) for your own product.
