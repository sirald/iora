# Security

Iora is unaudited software running on the Stellar **testnet**. Nothing here holds real value, and nothing here should
be used with real funds.

## Reporting a vulnerability

Please report privately to **hello@iorafi.com** with the subject "Security", not in a public issue. Include the
contract, the function, what you expected and what happened; a failing test or a testnet transaction hash helps most.
We will answer, fix and credit you (if you want) before anything is made public.

In scope: everything in this repository: `contracts/`, `keeper/`, the bots in `scripts/` and `web/` (the website, the
app and its serverless functions). A way to make the keeper or a bot move funds it should not is in scope too.

## Threat model

Scope: the `vault` contract (one multi-asset vault per user), the `factory`, the `filler`, the Blend v2 pool the vaults
supply to, the trading venues a fill goes through, the Blend pool's price oracle (stop orders and banded scheduled
orders only) and the keeper.

This is written by the project itself, not by an auditor. Each claim names the tests that check it (in
`contracts/*/src/test.rs`) or the testnet trial that showed it; where there is none, that is said.
Last updated: 7 December 2026, vault version 14, filler version 3.

### Actors and trust

| Actor | What it can do | Trust |
|---|---|---|
| Vault owner | Deposit, withdraw, place and cancel orders, claim rewards | Full (their own funds) |
| Keeper / anyone | Fill an order (`fill_via`, `cross`, `take`, `execute`); close an order whose `expiry` has passed; extend storage TTL | Untrusted |
| Filler contract (`fill_via`) | Receives the amount being filled, trades it along the route it is given, sends the proceeds back | Untrusted: any contract can be named; the vault checks the result itself |
| Other vault (`cross`), payer (`take`) | Delivers the bought token against the sold one | Untrusted: the vault checks what arrived |
| Blend pool | Holds the principal of the assets it lists | Partial: pool risk is principal risk |
| Trading venues (pools and routers) | Perform the swap | Untrusted: the vault checks the output itself |
| Guardian (factory) | Pause new vaults and new orders; edit the allowed token list; hand the role over in two steps | Partial: cannot move funds, cannot change code |
| Price oracle (the Blend pool's) | Sets the trigger and band of stop orders, and the band of a scheduled order that has one | Partial: only those orders depend on it |

### T1. The executor redirects funds

The tokens, the amount, the limit and where the output goes are fixed when the owner signs the order. The output goes
to the vault itself (the default, or when the owner's wallet cannot receive the token) or to the owner's wallet. The
executor names an address for the fill fee: at most the cap for the bought token, and only out of output above the
owner's minimum (for a stop order or a banded scheduled order, above the larger of the limit and the oracle band). If
the fee transfer fails, the owner keeps it. All four fill paths end in the same settlement code.

Tests: `exec_fee_comes_only_from_price_improvement`, `exec_fee_is_zero_at_the_limit`,
`exec_fee_on_stop_order_respects_oracle_band`, `filler_fill_pays_the_fee_only_from_what_beats_the_limit`,
`order_can_send_output_to_wallet`, `output_stays_in_vault_when_wallet_cannot_receive`.

### T2. The executor fills at a bad price

`amount_out_min = ceil(fill × 10^7 / limit_price)`. On every path the vault measures the balance it received and
reverts with `LimitNotMet` if it is short: after the built-in route's swap (`execute`, which also passes the minimum
to the router), after a filler's route (`fill_via`), after the other vault paid (`cross`) and after a payer paid
(`take`).

Tests: `order_rules`, `buy_order_keeps_output_in_vault_earning`, `take_fills_an_order_without_a_pool`,
`cross_cannot_break_either_limit`, `fill_through_a_filler_contract`; testnet fills on each path.

### T3. Capturing the price improvement inside the limit

The owner never gets a worse price than the limit. When the market is better than the limit, whoever fills the order
can keep the difference.

- With `take` nothing has to be moved: anyone may pay exactly what the limit asks and receive the sold token. An order
  whose limit is through the market is an offer anyone can accept at the limit.
- With `fill_via` the caller picks the filler and the route, so it can pick one that returns exactly the minimum.
- With the built-in route, a caller's own contract can "move the price, `execute`, move it back" in one transaction,
  funded by a flash loan.
- What is lost is only the improvement between the market and the limit. It matters most for orders placed at or
  through the market and during sudden moves.
- `max_impact_bps` does not prevent this. It applies to the built-in route only and measures one fill against the pool
  as it is at that moment; an attacker moves the pool first. The only hard protection is the limit price.
- An order fills in at most 20 pieces, so the impact limit cannot be bypassed by splitting, and a fill cannot leave a
  remainder smaller than the minimum fill.
- Iora's keeper passes everything a route returns on to the owner, less the capped fee. That is the keeper's behaviour,
  not a guarantee of the contract.

Tests: `order_rules`. Open: plain orders have no external price reference. Options before mainnet: a bound relative to
an oracle price, fills restricted to approved keepers, or accepting and documenting the risk. To be decided with an
auditor.

### T4. Routing through intermediate tokens

On the built-in route the executor may pass `via` to route a fill through one extra token (sell → via → buy). `via`
must be on the factory's allowed list and cannot be the token sold or bought; the vault authorizes exactly one
transfer, to the first pair. On a filler's route the vault does not look at the route at all. On both, the owner's
minimum is the same, so a bad route can only reduce the improvement above the limit (T3), never the limit itself.

Tests: `fill_through_an_intermediate_token`, `fill_through_a_filler_contract`; testnet trial (direct and routed fills,
invalid route rejected).

### T5. Spending the same balance twice

Per token, `reserved ≤ balance`. Placing an order and withdrawing are both limited to
`free = balance − reserved − buffer`. An order that sells one token never ties up another.

Tests: `reserves_are_tracked_per_token`, `only_owner_moves_funds`.

### T6. Rounding leaves a reservation short

Blend rounds the burned b-tokens up on every withdrawal, so each fill can reduce the reserve by slightly more than the
fill. For an asset with a share on Blend, 10,000 units (0.001 token) can never be placed into an order and cannot be
withdrawn while an order is open; with at most 20 fills per order this covers the rounding of many concurrent orders.
If the buffer is ever exceeded, the last piece waits with `PoolShortfall` until interest accrues or the owner cancels
and replaces the order. No funds are lost. Tokens that are not on Blend sit in the vault as plain balances and have no
buffer.

Tests: `reserves_are_tracked_per_token`, `non_reserve_token_waits_idle_and_can_be_traded`.

### T7. Blend lacks cash, or utilisation is pushed up on purpose

If the withdrawal fails, the transaction reverts and the order waits; a keeper can retry with a smaller fill. The owner
may be unable to withdraw for a while. This is part of pool risk.

Tests: covered in the earlier contract's suite (`low_blend_liquidity_reverts_then_partial_succeeds`); not repeated for
the current vault.

### T8. Loss in the Blend pool (oracle failure, bad debt)

Principal risk. Every vault supplies to the same pool, so a loss there affects every depositor. On testnet the pool is
Iora's own, and its oracle is Iora's adapter over Reflector, whose admin is an Iora key (see
[Oracle and price band](protocol/oracle-and-price-band.md)). Iora cannot make up a loss in the pool. Interest can be negative; the free balance never goes
below zero.

### T9. Blend changes its interface

The vault reads only the fields it needs from Blend's return structs. If a field is missing it stops with
`BlendFormat` instead of computing a wrong number.

### T10. Storage expires (TTL)

Every call extends the vault instance and the records it touches by about 30 days. The keeper extends vaults that have
not been touched for a long time, and the factory lets anyone extend its list entries. If records are archived anyway,
the app asks the owner to sign a one-time restore. The restore path has not been exercised on a real network.

### T11. Authorization chain

Where a contract the vault calls has to move the vault's tokens (Blend, the built-in route's first pair, the other
vault in `cross`), the vault authorizes it with `authorize_as_current_contract`, for the next call and one exact
transfer only. On `fill_via` the vault makes the transfer itself and authorizes nothing. Soroban does not let a
contract be re-entered while it is running, so neither a filler nor a venue can call back into the vault mid-fill.

Tests: `buy_order_keeps_output_in_vault_earning` and the `cross` and filler tests, which run with real authorization
checks and no signature from the executor.

### T12. Oracle-bound orders

A stop order's trigger is read from the Blend pool's oracle, not from a pool's spot price, so it cannot be moved inside
one transaction.

- A fill may be below the oracle-fair amount by at most the owner's band (0.5% to 10%), fees and price impact
  included. The band is checked on every fill path.
- `limit_price` is always the worst price and can be at most 10% beyond the trigger.
- The order does not run if the oracle price is older than 10 minutes or timestamped in the future.

Accepted limits: a jump past both trigger and limit makes the order wait; the trigger does not latch; a late oracle
update delays the stop; a wrong oracle price can trigger the order at the wrong time, though never below the limit.
The app keeps stop orders switched off on testnet until they have been tested against the live oracle.

Tests: `exec_fee_on_stop_order_respects_oracle_band`, `dca_without_a_price_limit_is_held_to_the_oracle_band`. The
detailed stop tests (manipulated pool price, stale oracle, band validation) exist for the earlier contract
(`contracts/order-vault`), whose stop logic was carried over; not all are ported to the current vault's suite.

### T13. Follow-up orders ("buy, then sell")

On each fill the output is placed into a reverse order in the same vault: no second vault, no transfer between
contracts, no target address to forge. The reverse order cannot sell below the buy price. If it cannot be opened (new
orders paused, token removed from the allowed list, amount too small), the fill still happens and the output stays as
free balance.

Tests: `buy_then_sell_inside_one_vault`, `follow_up_cannot_sell_below_buy_price`,
`pause_blocks_new_orders_but_not_fills_or_withdrawals`.

### T14. An order's `expiry`

The owner chooses `expiry`, with no upper limit; the app passes the largest value. An order with an earlier time cannot
fill after it, but its amount stays reserved until it is closed. Anyone can close it then, which only releases the
amount to the owner. Before that only the owner can cancel. Price is capped at 10^9 and a follow-up's duration at about
100 years, against overflow.

Tests: `only_owner_moves_funds`, `order_rules`, `an_order_can_stay_open_for_as_long_as_the_owner_wants`.

### T15. The owner's wallet cannot receive the output

If the output should go to the wallet and the wallet cannot receive it (no trustline), the fill still goes through and
the token waits in the vault (`held` event). A withdrawal has no such fallback: it reverts and the funds stay.

Tests: `output_stays_in_vault_when_wallet_cannot_receive`.

### T16. Phishing with a fake token

Orders are restricted to tokens on the factory's allowed list, so an owner cannot be tricked into signing an order
that buys a worthless token. Deposits and withdrawals are not restricted, so funds can always leave. The guardian can
add a token; a malicious one would still need the owner to sign an order for it. Removing a token blocks new orders
only.

Tests: `orders_only_between_allowed_tokens`, `allowed_tokens_are_guardian_controlled`; testnet trial.

### T17. The token list of a vault

A vault holds at most 12 different tokens. Since version 14, `forget` refuses a token that an open order is buying
(`TokenAwaited`, error 34), so an owner cannot free its place, fill the list with other tokens and leave the order
unable to receive its output. A per-token counter of open orders that buy it makes the check constant-cost.

Tests: `audit_forget_cannot_free_the_place_of_a_token_an_order_buys` and the `awaited` tests in the vault suite.

### T18. Keeper: single point, cost and abuse

- If no keeper runs, orders do not fill. Funds stay safe and withdrawable, and anyone can fill. Today one keeper runs,
  operated by the project; a standby keeper mode (a second keeper with its own key that fills only what the first has
  left fillable for a while) is written and tested but not yet running. This is a liveness risk, not a safety risk.
- A hostile user can open many vaults and small orders to make keepers spend fees. The keeper simulates every fill for
  free first, limits work per vault and per scan, backs off from orders that keep failing, has a minimum fill size and
  does not fill until the output above the limit covers the full fill fee. Network fees are held to a per-transaction cap and an hourly budget.
- Fee caps are per bought token and are copied into each vault when it is created. A token added to the allowed list
  later has no fee cap in existing vaults, so fills that buy it pay the executor nothing.
- No keeper write needs the keeper's own authorization, so the keeper never signs a transaction that carries
  authorization entries. A lying RPC server can therefore make it waste network fees within its budget, not move its
  funds.

### T19. Factory and deployment

- The factory's settings (vault code hash, pool, router, fee caps) cannot be changed and vaults cannot be upgraded. A
  mistake is fixed by deploying a new factory. Owners move with their own signature (`contracts/mover` moves a whole
  vault, balances and open orders, in one transaction). Until they do, an old vault keeps its own version's rules and
  the keeper keeps filling it.
- Opening a vault writes only entries derived from the owner's address. Since version 9 a bucket of the vault list is
  a chain with no cap, so it cannot be filled to block new vaults.
- The guardian is a single key today. Before mainnet it should be a multisig account.
- The code running on chain can be checked against this repository: see [DEPLOYMENTS.md](DEPLOYMENTS.md).

Tests: `create_vault_sets_up_owned_vault`, `one_vault_per_owner_and_distinct_addresses`, `listing_and_ttl`,
`many_vaults_in_one_bucket_form_a_chain`, `only_guardian_controls_pause`, `guardian_change_needs_acceptance`,
`create_requires_owner_signature`.

### T20. A hostile filler or route (`fill_via`)

Any address can be named as the filler. The vault sends it exactly the amount being filled, calls its `swap` and counts
its own balance of the bought token. The most a filler can take is that one fill, and only by returning less than the
minimum, which undoes the whole transaction. The order must be open and the size allowed, a scheduled order must be
due and a stop order's trigger and band are checked, exactly as on the other paths. A vault cannot name itself. The
order's price impact setting does not apply here; the limit (and band) is the protection.

Tests: `fill_through_a_filler_contract`, `filler_fill_pays_the_fee_only_from_what_beats_the_limit`.

### T21. The filler contract itself

The filler has no owner, no settings and no storage. It runs the route it is given and then sends everything it holds
of the two tokens to the address the caller named. Its `swap` can be called by anyone and pays out whatever it holds,
so it must hold nothing between transactions, and it must never be given a token allowance: anyone could spend it
through a route. A route step can act in the filler's name only for the calls listed with that step, each once and
for exactly those arguments. A market swap through `swap_from` is as good as the minimum the app puts into it.

Tests (filler suite): `routes_through_two_venues_and_pays_everything_out`, `a_step_can_only_do_what_was_listed_for_it`,
`an_empty_route_just_returns_what_it_holds`, `a_router_that_calls_a_pool_for_its_caller`,
`a_route_through_an_intermediate_token_sweeps_what_is_left_of_it`, `a_wallet_swaps_through_the_filler_with_a_minimum`.

### T22. Fills without a pool (`take`, `cross`)

- `take`: the payer signs for the payment, the vault counts what arrived and only then releases the sold token.
- `cross`: the vault authorizes one transfer to the other contract, calls its `take` and counts what it received. If
  the other contract is not an Iora vault, it is in the position of a filler (T20).
- When two orders overlap, the contract accepts any price inside the overlap. Iora's keeper uses the middle price and
  crosses only if both owners do at least as well as in a pool; that is keeper policy (T3).

Tests: `take_fills_an_order_without_a_pool`, `two_vaults_cross_without_a_pool`,
`cross_shares_the_overlap_and_pays_the_fee_from_it`, `cross_cannot_break_either_limit`.

### T23. Scheduled orders (DCA)

- The vault enforces the schedule: a part cannot fill before it is due (`TooEarly`), a fill is always exactly one
  part, and a late part does not bring the following parts forward.
- Only one part is reserved at a time; if the free balance cannot cover the next part, the plan ends.
- A plan needs a limit price or an oracle band. With only a band (what the app sends when no price is typed), the
  oracle is the only protection: while it reports a wrong price, each part can be filled at that price, one per
  interval, until the plan ends or is cancelled. A real limit price caps that loss.

Tests: `dca_buys_one_part_at_a_time_until_the_vault_runs_out`, `dca_with_a_fixed_number_of_parts_and_a_late_fill`,
`dca_sell_waits_while_the_price_is_below_the_floor`, `dca_without_a_price_limit_is_held_to_the_oracle_band`,
`dca_rules`.

### T24. Website, invite gate and RPC servers

- The contracts cannot protect an owner who signs a bad order. A compromised or imitated website could build one. The
  wallet's signing window is the last check.
- The invite gate of the testnet app is an entry gate, not a security boundary: the contracts are public.
- The vault address a deposit, withdrawal or move uses is checked against the address the factory deploys that
  owner's vault at; any other answer from an RPC server is refused. A server that lies about prices can still lower a
  market swap's minimum; the minimum is shown before signing.
- If the site or the RPC servers are down, an owner can still cancel and withdraw with any Soroban tool
  ([FAILURE-MODES.md](FAILURE-MODES.md)).

## Known gaps

- No independent audit.
- No external price reference for plain limit orders, and the caller chooses the route (T3, T20).
- Oracle-bound orders are untested against a production oracle, and the current vault's suite does not repeat all the
  stop tests of the earlier contract (T12).
- A scheduled order without a price limit trusts the oracle completely (T23).
- The Blend cash shortfall path is tested for the earlier contract only (T7).
- The archive restore path is untested on a real network (T10).
- One keeper running, one guardian key (T18, T19).

## Decisions before an audit

Protocol fee and its caps, treasury address, keeper reward level, minimum order size, launch limits, how the guardian
role is held, and whether fills should be bound to a price reference or to approved fillers (T3, T20). These change how
funds flow, so they should be in the code before an audit starts.
