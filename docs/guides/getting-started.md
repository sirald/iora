# Getting started

Iora runs on the Stellar **testnet**. Everything here uses free test funds; nothing has real value. Setting up takes
about five minutes.

## 1. Get an invite

The testnet app is invite-only during the beta. Ask for access through the beta form on https://iorafi.com. You get an
invite code, or your wallet is added to the access list.

The invite only opens the app. It is not a security feature: the contracts are public on Stellar and can be used
without the site.

## 2. Install a wallet

Install the **Varial** browser extension (varialwallet.com) and create a wallet. Varial is Freighter's new name; if you
already have Freighter, it is the same wallet.

Never share your recovery phrase with anyone, Iora included. Iora will never ask for it.

## 3. Switch the wallet to testnet

In the wallet's settings, choose the **Testnet** network.

## 4. Connect

Open https://iorafi.com/app.html, enter your invite code if asked, and press **Connect wallet**. Always check that the
address bar says `iorafi.com`.

## 5. Get test funds

On the app's **Test funds** page:

| Step | What it does |
|---|---|
| Get 10,000 test XLM | Funds a new testnet account once (XLM pays network fees) |
| Add USDC trustline | Lets your account hold USDC (a one-time Stellar setting) |
| Get 100 test USDC | Once a day. This is Circle's testnet USDC |

Once the USDC trustline is added, you can also sell some XLM for USDC with a **Market** order on the Trade page, or use Circle's own testnet faucet.

Test USDC from other faucets (older Blend or Soroswap test tokens) has the same name but a different issuer, so it is a
different token and will not show up. Iora uses Circle's testnet USDC, issuer
`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`.

## 6. Open your vault

On the **Trade** page press **Open my vault** and sign. This deploys your own vault contract. You do it once: the same
vault holds all your coins and is used for buying and selling. See [The vault](vault.md).

## 7. Deposit

On the **Portfolio** page choose an asset, enter an amount and press **Deposit**. Assets the lending pool lists (on
testnet: USDC and XLM) start earning interest on Blend at once. When you deposit XLM, the app keeps at least 5 XLM in
your wallet for network fees.

## 8. Place an order

Pick the pair at the top of the Trade page, choose **Buy** or **Sell**, fill in the form, review and sign. Your open
orders show as dashed lines on the price chart. See [Placing orders](orders.md).

## Next

- [Placing orders](orders.md): limit, scaled, market, DCA, take profit, stop loss
- [The vault](vault.md): balances, interest, withdrawals, moving to a newer version
- [FAQ](faq.md)
- [Failure modes](../FAILURE-MODES.md): how to withdraw if the website is down
