# Architecture

Iora is a limit order app on Stellar (Soroban) whose waiting funds earn interest on Blend (today USDC and XLM; Iora's
test coins wait without interest). This page explains how the
pieces fit; the README has the full function tables and [SECURITY.md](SECURITY.md) the threat model.

## The pieces

```mermaid
flowchart LR
    owner([Owner wallet]) -- deposit / place / cancel / withdraw --> vault
    subgraph Iora contracts
      factory[Factory<br/>one vault per owner,<br/>allowed tokens, pause]
      vault[Vault<br/>one per owner,<br/>up to 12 tokens]
      filler[Filler<br/>stateless route runner]
      mover[Mover<br/>vault to newer factory]
    end
    factory -- deploys --> vault
    vault -- supply / withdraw --> blend[(Blend v2 pool)]
    blend -. prices .-> oracle[Oracle adapter<br/>over Reflector]
    keeper([Keeper, or anyone]) -- fill_via / cross / take / execute --> vault
    vault -- fill amount --> filler
    filler -- swaps --> venues[(Trading venues)]
    filler -- proceeds --> vault
    vault -. reads stop / band price .-> blend
```

| Piece | Where | Holds funds? | Can be changed? |
|---|---|---|---|
| Factory | `contracts/factory` | No | Settings fixed at deployment. The guardian can only pause new vaults and orders and edit the allowed token list |
| Vault | `contracts/vault` | Yes: the owner's tokens, mostly as Blend supply positions | No upgrade function. A new version means a new factory |
| Filler | `contracts/filler` | Only inside one transaction | No owner, no settings, no storage |
| Mover | `contracts/mover` | Only inside one transaction | No admin, no state |
| Blend oracle adapter | `contracts/blend-oracle` | No | Yes: an Iora admin key can change its token table, max_age and Reflector address, and upgrade its code (testnet) |
| USDC exchange | `contracts/usdc-exchange` | Testnet USDC float | Yes: an admin can change the per-wallet cap and withdraw the float (testnet only) |
| Batch | `contracts/batch` | Only inside one transaction | No owner, no settings, no storage. Calls each vault's `execute` in turn |
| Keeper | `keeper/` | Only XLM for network fees | Operated by the project; anyone can run their own |
| Website and app | `web/`, https://iorafi.com | No | Builds transactions; the owner's wallet signs them |

## The life of an order

1. **Open a vault.** `factory.create_vault(owner)` deploys the owner's vault at an address derived from the owner's
   address. One vault per owner.
2. **Deposit.** `vault.deposit(token, amount)` takes the token from the wallet. If the Blend pool has a market for it,
   it is supplied at once and earns interest; otherwise it waits in the vault.
3. **Place an order.** `vault.place_order(...)` reserves the amount. The reserved amount stays on Blend and keeps
   earning. Order types: limit (both directions, partial fills), stop (oracle trigger), scheduled (DCA) and
   buy-then-sell (a follow-up order opened from each fill).
4. **Fill.** Anyone may call one of four fill functions. The vault takes exactly the fill amount out of Blend, has it
   traded, counts what arrived and reverts the whole transaction if it is below
   `ceil(fill × 10^7 / limit_price)`. The output is supplied back to Blend (kept in the vault) or sent to the wallet.
   A capped fee goes to the caller's chosen address, only out of output above the limit.
5. **Cancel or withdraw.** The owner can cancel and withdraw at any time, with or without the app or a keeper.

```mermaid
sequenceDiagram
    participant K as Keeper
    participant V as Vault
    participant B as Blend pool
    participant F as Filler
    participant P as Venue(s)
    K->>V: fill_via(executor, id, amount, filler, route)
    V->>B: withdraw amount of the sold token
    B-->>V: sold token
    V->>F: transfer amount, then swap(sell, buy, amount, vault, route)
    F->>P: route steps (one or more pools)
    P-->>F: bought token
    F-->>V: everything it holds of both tokens
    V->>V: received ≥ limit minimum? otherwise revert all
    V->>B: supply the output (or send it to the owner's wallet)
    V-->>K: fee from the surplus only, capped
```

## The four fill paths

| Path | Where the bought token comes from | What the vault authorizes |
|---|---|---|
| `fill_via` | A filler contract runs a route the caller gives it: one pool, several pools of several venues, or two steps through an intermediate token | Nothing: the vault makes one transfer itself |
| `cross` | An opposite order in another vault; no pool | One transfer, to the other vault's `take` |
| `take` | A payer who sends the bought token straight in | Nothing: the payer signs for the payment |
| `execute` | The vault's built-in route (the router it was created with), direct or through one allowed token | One transfer, to the first pair |

All four end in the same settlement code, so the limit, the fee cap, the stop band and the DCA schedule are checked
the same way on each.

## Keeper

The keeper is an off-chain bot. It has no special rights in the contracts: everything it does, anyone can do.

- On each new ledger (about every 5 seconds) it reads order events. Vaults with open orders are read on every ledger
  while an order is near its limit; otherwise a full scan runs about every 30 seconds, plus a slow rotating sweep.
- For each fillable order it quotes the venues it knows (Soroswap, Aquarius, Phoenix, Comet), compares crosses
  against pools, simulates the fill for free and sends it only if the simulation passes and the output above the limit is
  at least the full fill-fee cap.
- It checks prices against a reference (the median of several public exchange tickers when they agree, with the
  oracle as a cross-check) so it does not fill crosses at a price far from the market.
- It passes the whole route output to the owner, minus the capped fee. That is its policy, not a contract rule.
- Fills through the vault's built-in route that are ready at the same time go out together, up to 5 per transaction,
  through the batch contract.
- It extends the storage lifetime (TTL) of vaults and factory entries that have not been touched for a while.
- Network fees are held to a per-transaction cap and an hourly budget. It never signs a transaction that carries
  authorization entries.
- A standby mode exists: a second keeper with its own key, run elsewhere, that fills only what has stayed fillable for
  a grace period. It is written and tested but not running yet.
- A separate heartbeat check alarms when the keeper stops, its main loop stalls, or RPC errors pile up.

The keeper's code is in `keeper/`. The contracts do not depend on it being honest: a hostile keeper can delay
fills or keep the improvement between the market and the limit (threat model T3), never take less than the limit for
the owner.

## Versions

Vaults cannot be upgraded. Each new vault version comes with a new factory, the old factory and its vaults keep
working under their own rules, and the keeper keeps filling them. The app offers a one-signature move to the newest
factory through the mover, which moves balances and open orders together in one transaction.

| Version | What it added |
|---|---|
| 14 | `forget` refuses a token an open order is buying, so the 12-token list cannot be overfilled |
| 13 | Fills through any trading venue via the filler (`fill_via`) |
| 12 | No latest expiry: an order stays open until it fills or is cancelled |
| 11 | Scheduled orders (DCA) |
| 10 | Fills without a pool: `take` (a payer pays in directly) and `cross` (two vaults fill each other) |
| 9 | Vault list buckets became uncapped chains, so a bucket cannot be filled to block new vaults |
| 8 | One multi-asset vault per owner (before: two vaults per pair, `contracts/order-vault`) |

## Units

Every token in a vault uses 7 decimals. Prices are "sell token paid per 1 unit of buy token", 7 decimals. See the
README's Units section for the exact formulas.
