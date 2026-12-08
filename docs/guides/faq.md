# FAQ

**Is this real money?**
No. Iora runs on the Stellar testnet only. Every token has no value.

**Does Iora hold my funds?**
No. Your funds are in your own vault contract and, through it, in the Blend lending pool. Neither Iora nor the keeper
can withdraw them, and nobody can upgrade your vault. On testnet Iora does run that lending pool; see
[The vault, Risks](vault.md#risks).

**Can I sell, not just buy?**
Yes. The same vault holds all your coins. On the Sell side, set the price at which a coin is sold for USDC; it keeps
earning (if the pool lists it) until then.

**Why hasn't my order filled?**
The usual reasons:
- the market has not passed your limit by enough to cover the small fill fee (tiny orders need a bigger move);
- the Blend pool is short of cash at that moment;
- the only route available is the vault's built-in pool and it is too thin for your price impact limit;
- the market price is outside the keeper's band around the reference price, or the keeper has no reliable price for
  the pair and has closed it for now ([Oracle and price band](../protocol/oracle-and-price-band.md));
- a DCA part is not due yet, or the price is beyond the plan's limit.

The orders list on the Trade page shows the status.

**Did I get the best price?**
You always get at least your limit; that is the contract's guarantee. Iora's keeper looks for the route that returns
the most and passes the extra on to you, less a capped fill fee. Anyone may fill an order, so a better price than your
limit is not guaranteed. See [Trading mechanics](../protocol/trading-mechanics.md).

**What does Iora charge?**
During the testnet beta there is no protocol fee. Whoever fills an order (usually Iora's keeper) takes a small capped
fill fee, paid in the coin the order buys and only out of the part above your limit (at most 0.003 USDC per fill when
buying USDC, 0.02 XLM when buying XLM). Iora's keeper fills only once the price is far enough past your limit to cover
that fee. Fees will be reviewed before mainnet.

**I got test USDC from another faucet. Why doesn't it show?**
On Stellar a token is its name plus its issuer. Iora uses Circle's testnet USDC. USDC from older Blend or Soroswap test
faucets has a different issuer, so it is a different token. Get the right one on the Test funds page.

**What are iBTC, iETH and the other "i" coins?**
Iora's own testnet tokens, named "i" plus the coin they follow. Iora issues them, they have no value, and their pools
are kept near the real price of that coin from the Reflector oracle. Until the lending pool lists them they earn no
interest.

**Can I lose money?**
On testnet only test funds are used. In general: bad debt in the lending pool, a contract bug or a phishing site
could cause losses. See [SECURITY.md](../SECURITY.md).

**How much interest will I earn?**
It depends on how much of the pool is borrowed and changes all the time. The Portfolio page shows what you have
earned.

**What if the website or the keeper is down?**
Orders wait; your funds are not affected. You can cancel and withdraw with any Soroban tool. See
[Failure modes](../FAILURE-MODES.md).

**Can I run my own keeper?**
Yes. Filling is permissionless: every fill function can be called by anyone, and the contract checks the result.
Iora's keeper is in `keeper/`; [Running the keeper](../../README.md#running-the-keeper) shows how to start it with your own key.

**Is the code audited?**
Not yet. The threat model is in [SECURITY.md](../SECURITY.md). Please report vulnerabilities privately to
hello@iorafi.com with the subject "Security".
