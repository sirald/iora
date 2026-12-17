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

### What users are told before they sign

Every order summary in the app ends with these two sentences (`web/src/sign-notes.js`; a test keeps this document
and the app in step):

- A limit order guarantees your limit price or better, not the best price on the market: it fills at the first price that reaches your limit, even if the market moves further afterwards.
- If Iora pauses the contracts (the emergency stop), new vaults and new orders are blocked, but orders already open can still fill. Cancel an order to be sure it does not.

A notice after a pause says the same: the pause does not stop open orders; owners who want them stopped cancel them.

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

## Drills

Each drill is written down with its date, the transaction hashes and what was measured. Testnet drills need the
operator's approval and keys; nothing here runs on its own.

| Drill | Where | Status |
|---|---|---|
| Standby takeover: primary and standby run together and only one fill is sent (the primary's); with the primary down the standby fills after its grace | Local, `keeper/test/standby-e2e.test.js` ("drill: …"), real `keeper.js` against the fake network | Passes in CI. Measured: 10 ledgers for a grace of 10 (about 50 s at 5 s per ledger, default grace 12 ledgers: about 60 s) |
| Standby takeover on testnet: stop the primary, time the standby's first fill from its status file (`standby_fills`, the fill's ledger) | Testnet, a standby with its own key on another machine | To do |
| Guardian key: today one key. Move the guardian to a multisig account (Stellar account signers, threshold 2 of 3, keys held apart), then `propose_guardian` / `accept_guardian` on each factory; practise a pause and an unpause with two signers, and recovering when one signer's key is lost (the other two replace it) | Testnet | To do |
| Archive restore: let a test vault's order and balance entries expire (no TTL upkeep), then restore them from the app, cancel the order and withdraw; record that balances and reserved amounts are what they were | Testnet (the local test environment does not archive entries) | To do |

## Reporting

Security problems: privately to hello@iorafi.com, subject "Security". See [SECURITY.md](SECURITY.md).
