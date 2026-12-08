# Oracle and price band

Iora uses prices in two separate places, and they work differently:

| Where | What it protects | Enforced by |
|---|---|---|
| **On chain**: stop orders and DCA plans with a band | The order itself: it cannot fill outside its band of the oracle price | The vault contract |
| **Off chain**: Iora keeper's price band | Which pools and crosses Iora's keeper is willing to use for any fill | The keeper (policy, not a contract rule) |

A plain limit order has no price reference in the contract: its limit is the only on-chain protection (threat model
T3 in [SECURITY.md](../SECURITY.md)). The keeper's band is an extra layer on top.

## The oracle chain

```
Reflector oracle (testnet)  →  Iora's oracle adapter (contracts/blend-oracle)  →  Blend pool and Iora vaults
   prices by symbol, 14 dec.       SEP-40 lastprice(token), 7 decimals
```

- [Reflector](https://reflector.network) publishes prices by symbol (`USDC`, `XLM`, `BTC`, …) every 5 minutes on
  testnet.
- Iora's **oracle adapter** (`CCSZNMAXTNMIZNGDBLIZYKLOZG3LYKSIXCYC7GKWLOBLSMUPX7MKPHDF`) maps each token address to a
  Reflector symbol and answers `lastprice(token)` in the SEP-40 format Blend expects. It returns **no price** when
  Reflector's price is older than its `max_age` (default 15 minutes), when the token is unknown, or when the price is
  zero or negative.
- The Blend pool reads prices from the adapter. So do the vaults, for stop orders and banded DCA plans.
- The adapter has an admin (an Iora key on testnet) who can change the token table, `max_age` and the Reflector
  address, and upgrade the adapter's code, with immediate effect. A wrong price could affect Blend borrowing and
  banded DCA plans. This is listed under the lending pool risks in [The vault](../guides/vault.md#risks).

## On chain: what the vault checks

For a **stop order** and for a **DCA plan with a band**:

- The oracle price must be at most **10 minutes** old and not in the future; otherwise the fill fails with
  `OracleUnavailable` and the order waits.
- The fill's output may be below the oracle-fair amount by at most the order's band, chosen by the owner between
  **0.5% and 10%** (the app uses **3%**). Pool fees and price impact count inside the band.
- A stop order fills only while the oracle price is at or past its trigger, and its limit (at most 10% beyond the
  trigger) is still the worst price.
- A DCA plan whose price limit is left at its maximum (no limit typed) must have a band; the band is then its only
  protection.

These checks are the same on all four fill paths. A pool's spot price is never used, so nobody can trigger a stop or
pass a band by moving a pool inside one transaction.

## Off chain: the keeper's price band

Before Iora's keeper uses a pool for any fill, or crosses two orders, it compares the price with a **reference price**.

### The reference

In this order:

1. **Exchange prices** (since 3 December 2026). The keeper reads public tickers from Coinbase, Kraken, Bitstamp, OKX
   and Binance. When at least **2** of them gave the coin's price in the last **90 seconds** and they agree within
   **2%**, their median is the reference.
2. **The oracle** (Reflector through the adapter), when its price is at most 10 minutes old.
3. Fallbacks when neither is available: 1.0 for a USD stablecoin; the oracle's last price up to 30 minutes old; the
   price of Iora's reference pool if it is at most 5 minutes old.
4. **None of these: the pair is closed.** No fill and no cross until a reference comes back. The keeper fails closed.
   The only pool it may use as a reference is Iora's reference pool, and only as the last fallback, when neither the
   exchanges nor the oracle (even a 30-minute-old price) give one.

When exchange prices are the reference, the oracle becomes the check: if the exchanges and the oracle are more than
**10%** apart, the pair is closed as well. When the oracle has no price at all, the exchange price is used without
this check.

### The band

- A pool that would give the order **less** than the reference rate is used only within **3%** of it (5% until
  3 December 2026).
- A pool that would give the order **more** than the reference (good for the owner) may be up to **20%** off. The cap
  keeps out pools that are not a market at all.
- Crosses use the two-sided band: a better price for one order is a worse price for the other.

### Why exchange prices were added

Testnet trials on 3 December 2026 found a gap. An 11% dump of Iora's reference pool did not fill a limit order (the
band held), but the trials showed that once the oracle had been stale for more than 30 minutes, the keeper fell back
to that same pool's price as its reference, so a dumped pool could have passed its own band. The same day the band
became one-sided and narrower (3%), and exchange prices became the first reference, checked against the oracle. While the
exchanges give a price, a stale oracle or a dumped pool can no longer move the band.

## What this means for an order

- A limit order fills only when its limit is met **and** a route within the band exists. During fast moves, or while
  no reliable price is available, it can wait even though some pool would meet the limit.
- None of the keeper's rules can make a fill worse than the limit; they only make the keeper fill less often.
- Another keeper does not have to follow these rules. The contract's limit (and, for stop and DCA orders, the
  on-chain band) is what holds against anyone.
