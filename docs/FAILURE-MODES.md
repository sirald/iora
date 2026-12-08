# Failure modes

What happens when something Iora depends on stops working. For each one: what stops, what keeps working, and what the
owner of a vault can still do.

The rule behind every row: **a dependency that fails can delay a fill, never make one worse than the owner's limit,
and never stop the owner from cancelling and withdrawing** (except where Blend itself has no cash to give back).

## The table

| What fails | What stops | What keeps working | Owner can still |
|---|---|---|---|
| **The keeper** (crashed, out of fee money, server down) | Fills by Iora's keeper. The keeper's daily renewal of idle vaults' storage on the ledger (see the Storage archived row) | Every contract function. Filling is open to anyone: another keeper, a standby keeper, or the owner's own script | Cancel, withdraw, deposit, place orders |
| **Blend pool short of cash** (high utilisation) | Fills that need to withdraw more than the pool has; withdrawals larger than the pool's cash | Orders keep their reservation and keep earning. A smaller fill or a later retry can go through. Tokens not on Blend are not affected | Cancel; withdraw once cash returns. Funds are not lost, only delayed (threat model T7) |
| **Blend pool loss** (bad debt, oracle failure inside Blend) | Nothing stops, but the supplied principal can shrink. Every vault supplies to the same pool | Order logic and limits | Withdraw what is left. Iora cannot make up a pool loss (T8) |
| **Price oracle** stale (older than 10 minutes), missing or in the future | Stop orders and scheduled orders that carry an oracle band (`OracleUnavailable`) | Plain limit orders, crosses, `take`, deposits, withdrawals | Cancel; place a plain limit order instead |
| **Price oracle wrong** but fresh | Nothing stops | A stop order still never fills below its limit. A scheduled order with **no** price limit can fill each part at the wrong price, one part per interval (T23) | Cancel the plan; set a real limit price on plans |
| **A trading venue** (pool drained, router broken, venue down) | Routes through that venue | Other venues through the filler, crosses between vaults, `take` | Nothing to do; the order waits |
| **The filler** misbehaves or is replaced by a hostile one | Fills it handles badly fail and are undone; nothing moves | The vault counts what came back; less than the limit undoes the whole transaction. Other fill paths | Nothing to do (T20) |
| **Soroban RPC servers** (the app's or the keeper's) | The app's reads and the keeper's scans through that server. The keeper switches between several servers | The chain itself | Use any other RPC server or Soroban tool (Stellar CLI, Stellar Lab) to cancel and withdraw |
| **The website** (iorafi.com down, or a fake copy) | Using Iora through the site | All contracts | Cancel and withdraw with the Stellar CLI (below). Never sign an order the wallet shows with an unexpected limit or destination (T24) |
| **The guardian key** lost | Pausing, editing the allowed token list | Everything else: the guardian has no power over funds | Everything |
| **The guardian key** stolen | Nothing about funds. The thief could pause new vaults and new orders, or add a token to the allowed list | Fills of existing orders, cancellations, withdrawals | Everything; never sign an order for a token you do not know (T16) |
| **Storage archived** (TTL ran out) | Calls that touch the archived entries, until restored | Everything else | Sign a one-time restore (the app asks for it). Not yet tested on a real network (T10) |
| **Stellar testnet reset** | Everything: testnet is wiped from time to time | — | Nothing held on testnet has value. Contracts are redeployed after a reset |

## Withdrawing without the website

The owner needs only their wallet key and the Stellar CLI. `2^127 - 1` (`170141183460469231731687303715884105727`)
withdraws everything free, interest included.

```bash
FACTORY=CBGQQWKM4TM5QFRCEJPBLSMXGRWOXUBJQUQ2FKDRBEJZYGV37MM4SB5L
ME=<your account address>

# your vault
stellar contract invoke --id $FACTORY --network testnet -- vault_of --owner $ME

# what it holds, and the open orders
stellar contract invoke --id <vault> --network testnet -- positions
stellar contract invoke --id <vault> --network testnet -- order_count
stellar contract invoke --id <vault> --network testnet -- get_order --order_id <n>

# cancel an order, then withdraw (signed with your key)
stellar contract invoke --id <vault> --network testnet --source <your key> -- cancel_order --order_id <n>
stellar contract invoke --id <vault> --network testnet --source <your key> -- \
  withdraw --token <token contract> --amount 170141183460469231731687303715884105727
```

If the vault was opened under an older factory, call `vault_of` on that factory instead; the addresses are in
`testnet/generations.env` and `testnet/old-factories.env` (see [DEPLOYMENTS.md](DEPLOYMENTS.md#earlier-versions)).

## Liveness versus safety

Every row above is either a delay (an order fills later, a withdrawal waits for Blend's cash) or a risk the owner
accepts by choosing the pool (a Blend loss) or by signing an order without a price limit. No failure of the keeper,
the website, the RPC servers, a venue or the filler lets anyone take an owner's funds or fill below the owner's limit.
