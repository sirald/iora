# Placing orders

Every market is a coin against USDC. The **Trade** page has a **Buy** and a **Sell** side; both work on the same vault.
Until an order fills, the amount behind it keeps earning on Blend (if the lending pool lists that asset).

| Order type | What it does | Where in the app |
|---|---|---|
| Limit | Buy at or below your price, or sell at or above it | Order form, Limit |
| Scaled | Several limit orders spread between two prices | Order form, Scaled |
| Market | Swap now, straight from your wallet (no vault) | Order form, Market |
| DCA | Buy or sell a fixed amount at a fixed interval | DCA tab |
| Take profit | A buy that opens its own sell order when it fills | Buy side, "Take profit" |
| Stop loss | Sell when the oracle price falls to your stop | Off on testnet (see below) |

## Limit orders

| Field | Meaning |
|---|---|
| Amount | The USDC (buy) or the coin (sell) set aside. It is reserved from your available balance |
| Limit | Buy: the most USDC you pay for 1 coin. Sell: the least USDC you accept for 1 coin. The order fills at this price or better, never worse |
| Minimum fill | The smallest piece the order may fill in; only the last remainder can be smaller. Empty: a quarter of the amount. The contract allows at most 20 pieces |
| Max price impact | How far one fill may move the pool, checked only when the order fills through the vault's built-in route. Fills through Iora's filler are protected by your limit price instead. Default 3% |
| Keep it in my vault | Ticked (default): what the order buys stays in the vault and earns interest if the lending pool lists it. Unticked: it goes to your wallet |

Orders have no end date: they stay open until they fill or you cancel them.

**Your limit is a guarantee; a better price is not.** The contract computes the minimum you must receive from your
limit and checks it after the trade. If the market is better than your limit when the order fills, Iora's keeper
passes the extra on to you, less a small capped fill fee. Anyone can fill an order, though, and someone else could
arrange a fill at exactly your limit and keep the difference. Set the price you actually want. Details:
[Trading mechanics](../protocol/trading-mechanics.md).

### Partial fills

An order can fill in several pieces, for example when a pool cannot take the whole amount within your price impact
limit. Each piece is its own transaction and each meets your limit on its own. The orders list shows how much has
filled and your average price.

### Order states

| State | Meaning |
|---|---|
| Open | Waiting for the price. The reserved amount keeps earning if the lending pool lists that asset |
| Open, partly filled | Still open; the Filled column shows how much has filled, and what it bought is already in your vault (or wallet) |
| Filled | The whole amount is spent |
| Cancelled | You cancelled it; the unfilled part is back in your available balance at once |

## Scaled orders

A scaled order places several limit orders at once, spread between two prices. Each is an ordinary limit order and
can be cancelled on its own.

## Market orders

A market order swaps straight from your wallet through Iora's filler contract, along the best route the app finds. It
does not use your vault. Your wallet signs the exact amount, the route and the minimum you receive; the swap fails if
less would come back. Check the minimum before you sign.

## DCA (scheduled orders)

A DCA plan buys or sells a fixed amount at a fixed interval, for example 50 USDC of XLM every day. The schedule is
enforced by your vault contract, not by the keeper: a part cannot fill before it is due, and each fill is exactly one
part.

| Field | Meaning |
|---|---|
| Amount each time | What one part spends (buying, in USDC) or sells (selling, in the coin) |
| Interval | 1 minute to 28 days. The first part is due at once |
| Stop after | Optional number of parts. Empty: the plan runs while your vault can cover the next part |
| Price limit | Optional ceiling (buying) or floor (selling). Beyond it, the plan waits; a part that was due fills when the price allows, and missed parts do not fill in a burst |

Only the next part is reserved. The rest of your balance stays free, keeps earning and can be withdrawn. When the vault
cannot cover the next part, the plan ends; a later deposit does not restart it. Cancel stops a plan at any time.

A plan without a price limit is held to the oracle instead: each part must get a price no more than 3% worse than the
oracle price at that moment, or it waits. That stops someone from moving a pool to fill your part cheaply, but it trusts the oracle
completely. **Give a plan a price limit** if you want a hard cap. See
[Oracle and price band](../protocol/oracle-and-price-band.md).

## Take profit

On the Buy side, tick **Take profit** and type a price before you place the buy. When the buy fills, the coin stays in
your vault and a sell order for it opens in the same transaction at your take profit price. There is nothing extra to
sign. The take profit price must be above your buy price. If new orders are paused at that moment, the buy still
fills and the coin waits in your vault.

For a buy that already filled, the orders table has a **Sell higher** button that places a sell order above what you
paid.

## Stop loss

The vault supports stop orders: the order fills only while the oracle price is at or past your stop, never more than
a band you choose (0.5% to 10%, 3% in the app) below the oracle price, and never below your limit. The trigger reads
the lending pool's oracle, not a swap pool, so nobody can trigger it by pushing a pool price for a moment.

Stop loss is **switched off in the app** during the testnet beta. The contract supports it; it will be turned on after
more testing against the live oracle.

## Cancelling

Press **Cancel** in the orders list and sign. Several open orders at the same price are shown as one row; cancelling
that row asks you to sign once for each order in it. The unfilled amount returns to your available balance at once. Cancelling
never needs the keeper or the website; see [Failure modes](../FAILURE-MODES.md) for doing it with the Stellar CLI.
