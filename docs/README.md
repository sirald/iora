# Iora documentation

Iora runs on the Stellar **testnet** only. The contracts are not audited. Do not use real funds.

## Guides (for users)

| Page | What it covers |
|---|---|
| [Getting started](guides/getting-started.md) | Invite, wallet, testnet, test funds, opening a vault, first order |
| [Placing orders](guides/orders.md) | Limit, scaled, market, DCA, take profit, stop loss, cancelling |
| [The vault](guides/vault.md) | Balances, interest, deposits and withdrawals, newer versions, risks |
| [FAQ](guides/faq.md) | Common questions |

## Protocol (how it works)

| Page | What it covers |
|---|---|
| [Architecture](ARCHITECTURE.md) | The contracts, the keeper and the life of an order |
| [Trading mechanics](protocol/trading-mechanics.md) | How a fill works, what the keeper may decide, the fill fee |
| [Oracle and price band](protocol/oracle-and-price-band.md) | Reflector, the oracle adapter, on-chain bands, the keeper's price band |
| [Deployments](DEPLOYMENTS.md) | Network settings, contract addresses, on-chain hash checks |
| [Changelog](CHANGELOG.md) | Contract versions and keeper changes |

## Security and operations

| Page | What it covers |
|---|---|
| [Security](SECURITY.md) | How to report a vulnerability; the threat model |
| [Failure modes](FAILURE-MODES.md) | What happens when a dependency fails; withdrawing without the website |
| [Incident response](INCIDENT-RESPONSE.md) | What the project does when something goes wrong |
