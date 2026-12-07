# The vault

Your vault is a smart contract deployed for you by the Iora factory. Its address is derived from your wallet address,
so each wallet has exactly one vault (per factory version) and it can always be found again. Only your wallet can
deposit, withdraw, place or cancel orders.

Iora never pools user funds in a contract of its own. Each vault supplies to Blend in its own name, but every vault
supplies to the **same** Blend pool, so a loss in that pool affects every depositor (see [Risks](#risks)).

## What one vault holds

- Up to **12 different tokens**, each with 7 decimals.
- Only tokens on the factory's allowed list can be bought or sold by orders. Any token can be deposited and withdrawn,
  so funds can always leave.
- A token can be taken off the vault's list (`forget`) once the vault holds none of it and no open order buys it.

## The figures per asset

The **Portfolio** page shows, for each asset:

| Figure | Meaning |
|---|---|
| Balance on Blend | Principal plus interest, read live from Blend |
| Reserved for orders | What is still unfilled in open orders that sell this asset. It keeps earning until spent. An order selling one asset never ties up another |
| Available | Balance minus reserved: what you can withdraw or use for a new order. While an order is open on an asset supplied to Blend, 0.001 of it is held back as a rounding buffer |
| Interest earned | Balance minus principal. Principal is what you deposited plus what orders bought and left in the vault, less what you withdrew or spent |

## Where the interest comes from

Iora does not create yield. Your vault lends on Blend, and Blend borrowers pay interest. Lenders share it: the supply
rate is roughly the borrow rate times the pool's utilisation, so it rises when borrowing demand is high and falls when
it is low. Interest is added continuously and paid out when you withdraw or an order spends it.

- On testnet the lending pool lists **USDC and XLM**. Other coins wait in the vault without earning (the app says
  "earns no interest yet").
- On testnet the pool is Iora's own Blend v2 pool, and most of the borrowing comes from Iora's test bots, which keep
  rates close to real markets. Past rates are not a promise.
- BLND rewards are not claimed automatically. The owner can claim them to their wallet with `claim_rewards`; the app
  has no button for it yet.

## Depositing and withdrawing

- **Deposit** moves an asset from your wallet into the vault and, if the pool lists it, straight into Blend.
- **Withdraw** moves it back to your wallet and is limited to the available balance, so it can never take money an
  open order needs. Leave the amount empty to withdraw everything available, interest included. To withdraw reserved
  money, cancel the order first.
- A withdrawal can have to wait if the Blend pool is short of cash at that moment (high utilisation). High utilisation
  pushes rates up, which usually brings cash back quickly.

## What happens to what you buy

By default the coin an order buys stays in your vault, is supplied to Blend in the same transaction (if the pool lists
it) and starts earning. Untick **Keep it in my vault** to have it sent to your wallet. If your wallet cannot receive it
(no trustline), the fill still goes through and the coin waits in your vault.

## Newer vault versions

Vaults cannot be upgraded; nobody can change a deployed vault's code. When a new version comes out, a new factory is
deployed and your old vault keeps working under its own rules. The app offers a **move**: one signature moves your
balances and open orders to your vault in the newest factory, through the `mover` contract. See
[Changelog](../CHANGELOG.md) for what each version changed.

## Write down your vault address

The app shows your vault's address. If the website is ever unavailable, that address and your wallet are all you need
to cancel and withdraw with the Stellar CLI or Stellar Lab: see [Failure modes](../FAILURE-MODES.md).

## Risks

- **Lending pool.** Your deposit is in a Blend pool. On testnet that pool is run by Iora, which holds its admin role:
  it can change a coin's lending settings (queued for a week, public before they apply), some pool-wide settings at
  once, freeze the pool (repaying and withdrawing keep working) and change where the pool gets its prices. If a
  borrower's debt exceeds their collateral, the backstop covers it first; on testnet it holds only Iora's own deposit,
  so the rest would be spread across lenders, every vault included.
- **Smart contract.** All vaults run the same code, so a bug could affect every vault. The contracts are not audited.
- **Keeper.** If no keeper runs, orders wait. Funds are not at risk.
- **Phishing.** Check the address bar (`iorafi.com`) and read what your wallet asks you to sign.

The full list, with the tests behind each claim, is in [SECURITY.md](../SECURITY.md).
