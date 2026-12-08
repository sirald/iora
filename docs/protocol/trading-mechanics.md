# Trading mechanics

How an order is filled: what the contract enforces, what the keeper decides, and how the fill fee works. For the
function signatures see the README; for the threat model see [SECURITY.md](../SECURITY.md).

## The contract's side

A fill is a single Soroban transaction. Whatever path it takes, the vault:

1. checks the order is open, the fill size is allowed (`min_fill ≤ fill ≤ remaining`, and no remainder smaller than
   `min_fill`), a DCA part is due, and a stop order's trigger is met;
2. takes exactly the fill amount out of Blend (where the token is supplied);
3. hands that amount to the path the caller chose (below) and **measures** how much of the bought token arrived;
4. reverts everything if it received less than `ceil(fill × 10^7 / limit_price)`, or, for a stop order or a banded
   DCA plan, less than the oracle band allows;
5. pays the caller's fee out of the surplus (capped), then supplies the rest back to Blend or sends it to the owner's
   wallet, as the owner chose.

| Path | Where the bought token comes from |
|---|---|
| `fill_via` | The filler contract runs a route of plain contract calls: one pool, several pools across venues, or two steps through an intermediate token |
| `cross` | An opposite order in another vault; the two orders pay each other, no pool |
| `take` | A payer sends the bought token straight in |
| `execute` | The vault's built-in route (the router it was created with), direct or through one allowed token, with the order's price impact limit and a five-minute swap deadline |

## What the caller may and may not decide

| The caller (keeper or anyone) chooses | Fixed by the owner's signed order |
|---|---|
| Which order, and when | The tokens sold and bought |
| The fill size (within the order's rules) | The amount and the limit price |
| The path and the route | The minimum fill and the price impact limit |
| The address that receives the fill fee | Where the output goes (vault or owner's wallet) |
| | For stop and DCA orders: the trigger, the band, the schedule |

The caller cannot redirect output, sign for the owner, or make the vault pay more than the fee cap.

## The fill fee

- The fee is set per bought token when the factory is deployed and copied into each vault. On the current testnet
  factory: at most **0.003 USDC** per fill when the order buys USDC, **0.02 XLM** when it buys XLM.
- It is paid only out of output **above** the owner's minimum. At exactly the limit the fee is zero.
- Iora itself takes no cut during the testnet beta. Fees will be reviewed before mainnet.
- A token added to the allowed list after a vault was created has no fee cap in that vault, so fills that buy it pay
  no fee.

## Price improvement

When the market is better than the limit, a fill can return more than the minimum. The contract guarantees the limit,
not the improvement: since the caller picks the route, a caller could fill at exactly the limit and keep the
difference (threat model T3). What Iora's keeper does is policy, not a contract rule:

- it passes the whole route output to the vault, less the capped fee;
- it waits until the price has passed the limit by enough to cover the fee (a tiny fraction of a percent for most
  orders; very small orders need a bigger move).

## How Iora's keeper fills

The keeper's code is in `keeper/`; this is what it does, so its behaviour can be checked against the chain.

1. **Watch.** On every new ledger (about 5 seconds) it reads order events and the vaults that have open orders. While
   no order is near its limit, full scans run less often and new order events trigger one at once.
2. **Quote.** For each order it quotes the venues it knows (Soroswap, Aquarius, Phoenix, Comet) and builds the route
   that returns the most: one pool, the amount split across pools, or two steps through an intermediate coin. No venue
   is preferred; the one exception is Iora's reference pool, which is used for a single-pool route while it pays at
   most 0.25% less than the best pool.
3. **Check the price.** A route is used only if its price is within the band around a reference price
   ([Oracle and price band](oracle-and-price-band.md)). Without a reliable reference the pair is closed.
4. **Cross first.** Two opposite orders that meet each other's price can fill against each other without a pool. The
   keeper uses the middle price and crosses only if both owners do at least as well as in a pool.
5. **Size.** It tries the full remaining amount; if the price impact is too high it halves the piece, down to the
   order's minimum fill.
6. **Simulate.** Every fill is simulated first, for free. Each route leg carries its own minimum (its quote less
   0.5%), never below its share of what the limit requires. Only a fill whose simulation passes is sent.
7. **Send.** The signed transaction goes to several RPC servers at once (the same transaction can apply only once).
   Network fees are capped per transaction, per round and per hour. An order whose fill fails on chain three times
   rests for six hours. Fills through the vault's built-in route that are ready at the same time go out together in one
   transaction through the batch contract (at most 5); a batch that fails is retried one by one.

The keeper never signs a transaction that carries authorization entries: no fill needs its authorization, so it never
signs anything that could move its own funds.

A **standby keeper** mode exists: a second keeper with its own key, run elsewhere, which fills only what has stayed
fillable for about a minute (12 ledgers). It is written and tested but not running yet.

## Partial fills and the 20-piece limit

`min_fill` must be at least one twentieth of the amount, so an order fills in at most 20 pieces. This stops the price
impact limit from being bypassed by splitting and bounds the rounding the 0.001 buffer must cover.

## Blend cash

A fill withdraws from Blend. If the pool lacks cash for the full amount, the transaction reverts and the order waits;
the keeper tries a size the pool can cover, or waits for cash to return.
