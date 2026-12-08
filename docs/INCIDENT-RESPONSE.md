# Incident response

What the project does when something goes wrong, and what it can and cannot do. Iora is on testnet; this plan is
practised here so it exists before any mainnet launch.

## What the project can do

The contracts give the project very little power, on purpose.

| Lever | Who holds it | What it does | What it cannot do |
|---|---|---|---|
| `factory.set_paused(true)` | Guardian | Stops new vaults and new orders in that factory (take-profit sells are not opened while paused) | Stop fills of existing orders, cancellations or withdrawals |
| `factory.set_allowed(token, false)` | Guardian | Stops new orders that use the token, routes through it and take-profit sells in it | Cancel open orders (they can still fill directly); block deposits or withdrawals |
| Blend pool admin (testnet) | Iora | Change a coin's lending settings (queued for a week), freeze the pool, change its oracle | Move funds out of vaults. On mainnet the pool will not be Iora's |
| Stop the keeper | Operator | Iora's keeper stops filling | Stop anyone else from filling |
| Take the website down or show a notice | Operator | Users stop signing new transactions through the site | Anything on chain |
| Deploy a new factory | Deployer | New vaults get fixed code | Change or migrate existing vaults; owners move with their own signature |

There is no function that moves an owner's funds, upgrades a vault, or changes a factory's pool, router, code hash or
fee caps. A bug in a deployed vault is fixed by a new version, not by a patch.

## Severity

| Level | Example | First response |
|---|---|---|
| Critical | A way to take funds from a vault, or to fill below the owner's limit | Pause every factory, stop the keeper, notice on the site, start a fix |
| High | A way to block withdrawals, lock an order, or make the keeper sign something it should not | Pause the affected factory if new orders make it worse; stop the keeper if it is the target |
| Medium | Keeper stuck, app showing wrong balances, oracle feed wrong | Fix the off-chain part; notice on the site if users are affected |
| Low | Docs wrong, cosmetic issues | Normal fix |

## Steps

1. **Confirm.** Reproduce on testnet or in a contract test. Write down the transaction hashes and what was expected.
2. **Contain.** Use the levers above as far as the severity needs: pause new orders, remove a token from the allowed
   list, stop the keeper, put a notice on the site. Do not wait for a full understanding if funds are at risk.
3. **Tell users.** A short notice on https://iorafi.com and in the project's channels: what is affected, what users
   should do (usually: cancel and withdraw), and that the contracts still let them do so. Never ask anyone for keys or
   seed phrases.
4. **Fix.** Add a test that fails, fix the contract, run the full suite. A contract fix ships as a new vault version
   and a new factory, built by the release workflow so the hash can be checked against this repository.
5. **Move.** Point the app and the keeper at the new factory. Owners move with one signature through the mover; old
   vaults keep working until they do.
6. **Write it up.** Add what happened, its cause and the fix to the threat model ([SECURITY.md](SECURITY.md)) and, if
   it involved a dependency, to [FAILURE-MODES.md](FAILURE-MODES.md). Credit the reporter if they want it.

## Monitoring

- The keeper writes a heartbeat every few seconds. An outside check alarms when the heartbeat is old, the main loop
  has not moved, RPC errors pile up, or the daily storage upkeep has not run.
- The keeper alarms on failed fills, fee budget limits and RPC trouble.
- A standby keeper (a second keeper with its own key, run elsewhere) is prepared; when running, it fills what the main
  keeper has left fillable for about a minute, so a keeper outage turns into a short delay.

## Reporting

Security problems: privately to hello@iorafi.com, subject "Security". See [SECURITY.md](SECURITY.md).
