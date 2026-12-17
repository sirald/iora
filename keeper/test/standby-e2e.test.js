// End to end: the standby keeper's real process (keeper.js, unchanged, in a temporary copy, KEEPER_ROLE=standby)
// against the fake network on 127.0.0.1 (testing/fake-net.js, run by testing/run-keeper.js) with one vault and one
// order that can fill. Nothing leaves the machine.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { startFakeNet } from "../testing/fake-net.js";
import { marketOf, removeTemps, runKeeper } from "../testing/run-keeper.js";

after(removeTemps);

describe("the standby keeper, end to end (keeper.js against the fake network)", () => {
  test("it refuses to start with the primary keeper's own key, without PRIMARY_KEEPER, or with an unknown role", async () => {
    const net = await startFakeNet({ ledgerMs: 300 });
    try {
      const own = Keypair.random();
      const same = await runKeeper(net, null, { KEEPER_SECRET: own.secret(), KEEPER_ROLE: "standby", PRIMARY_KEEPER: own.publicKey() });
      assert.equal(same.code, 1, same.out);
      assert.match(same.out, /Not started: PRIMARY_KEEPER is this keeper's own address: a standby needs a key of its own/);
      const none = await runKeeper(net, null, { KEEPER_ROLE: "standby" });
      assert.equal(none.code, 1, none.out);
      assert.match(none.out, /Not started: KEEPER_ROLE=standby needs PRIMARY_KEEPER/);
      const typo = await runKeeper(net, null, { KEEPER_ROLE: "stand-by", PRIMARY_KEEPER: Keypair.random().publicKey() });
      assert.equal(typo.code, 1, typo.out);
      assert.match(typo.out, /Not started: KEEPER_ROLE=stand-by is not a role/);
      for (const r of [same, none, typo]) assert.equal(r.status, null, "no status.json: it stopped before anything else");
      assert.deepEqual(net.state.calls, {}, "nothing was asked of the network");
    } finally {
      await net.close();
    }
  });

  test("--once: the first scan only notes the fillable order; the second, a grace later, fills it", async () => {
    const market = marketOf();
    const net = await startFakeNet({ ledgerMs: 300, market });
    try {
      const primary = Keypair.random().publicKey();
      const r = await runKeeper(net, market, { KEEPER_ROLE: "standby", PRIMARY_KEEPER: primary, STANDBY_GRACE_LEDGERS: "3" });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, new RegExp(`role: STANDBY for the primary keeper ${primary}: .* for 3 ledgers`));
      const wait = r.out.match(/grace waiting \(standby\): fillable since ledger (\d+); sent at ledger (\d+)/);
      assert.ok(wait, r.out);
      assert.equal(Number(wait[2]), Number(wait[1]) + 3);
      assert.match(r.out, /standby --once, scan 1: 1 vaults, 1 open orders; 1 order\(s\) or pair\(s\) fillable now, within the grace \(nothing sent\)/);
      // one transaction, from the standby's own key, not before the grace was over
      assert.equal(net.state.sent.length, 1, r.out);
      assert.equal(net.state.sent[0].fn, "execute");
      assert.equal(net.state.sent[0].source, r.key.publicKey());
      assert.ok(net.state.sent[0].ledger >= Number(wait[2]), `sent at ledger ${net.state.sent[0].ledger}, due at ${wait[2]}`);
      assert.equal(net.state.orders[0].status, "Filled");
      assert.match(r.out, /FILLED .* 100\.0000 USDC -> 1000\.0000 XLM/);
      assert.match(r.out, /STANDBY FILL .* the primary keeper .* did not fill it/);
      assert.match(r.out, /standby --once, scan 2 \(ledger \d+\): 1 fill\(s\)/);
      assert.equal(r.status.role, "standby");
      assert.equal(r.status.standby_fills, 1);
      assert.equal(r.status.grace_waiting.count, 0);
      assert.equal(r.status.grace_waiting.grace_ledgers, 3);
      assert.equal(r.status.races_lost, 0);
      assert.equal(r.status.ttl_enabled, false); // TTL upkeep stays with the primary
    } finally {
      await net.close();
    }
  });

  test("--once: filled by someone else during the grace: the second scan sends nothing", async () => {
    const market = marketOf({ takenAfterLooks: 1 }); // the primary keeper fills it right after the standby's first look
    const net = await startFakeNet({ ledgerMs: 300, market });
    try {
      const r = await runKeeper(net, market, { KEEPER_ROLE: "standby", PRIMARY_KEEPER: Keypair.random().publicKey(), STANDBY_GRACE_LEDGERS: "3" });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /grace waiting \(standby\)/);
      assert.equal(net.state.sent.length, 0, r.out);
      assert.equal(net.state.calls.sendTransaction ?? 0, 0);
      assert.match(r.out, /standby --once, scan 2 \(ledger \d+\): 0 fill\(s\); 0 order\(s\) or pair\(s\) within the grace/);
      assert.doesNotMatch(r.out, /STANDBY FILL/);
      assert.equal(r.status.standby_fills, 0);
    } finally {
      await net.close();
    }
  });

  test("the primary keeper (no KEEPER_ROLE) fills the same order at once, as before", async () => {
    const market = marketOf();
    const net = await startFakeNet({ ledgerMs: 300, market });
    try {
      const r = await runKeeper(net, market);
      assert.equal(r.code, 0, r.out);
      assert.equal(net.state.sent.length, 1, r.out);
      assert.equal(net.state.orders[0].status, "Filled");
      assert.doesNotMatch(r.out, /grace waiting|STANDBY|standby --once/);
      assert.match(r.out, /round 1: 1 vaults, 1 open orders, 1 fills/);
      assert.equal(r.status.role, "primary");
      assert.equal(r.status.standby_fills, "off");
      assert.equal(r.status.grace_waiting, "off");
    } finally {
      await net.close();
    }
  });

  test("drill: primary and standby running together send one fill (the primary's); with the primary down the standby takes over after the grace", async (t) => {
    // Primary running: both keepers against the same chain at once. The standby sees the order, waits out its grace,
    // finds it filled by the primary, and sends nothing: no double send.
    const market = marketOf();
    const net = await startFakeNet({ ledgerMs: 300, market });
    try {
      const primaryKey = Keypair.random();
      const [p, s] = await Promise.all([
        runKeeper(net, market, { KEEPER_SECRET: primaryKey.secret() }),
        runKeeper(net, market, { KEEPER_ROLE: "standby", PRIMARY_KEEPER: primaryKey.publicKey(), STANDBY_GRACE_LEDGERS: "10" }),
      ]);
      assert.equal(p.code, 0, p.out);
      assert.equal(s.code, 0, s.out);
      assert.equal(net.state.sent.length, 1, `${p.out}\n${s.out}`);
      assert.equal(net.state.sent[0].source, primaryKey.publicKey());
      assert.equal(net.state.orders[0].status, "Filled");
      assert.doesNotMatch(s.out, /STANDBY FILL/);
      assert.equal(s.status.standby_fills, 0);
    } finally {
      await net.close();
    }

    // Primary down: the standby alone. Takeover time = from the ledger the order became fillable to the ledger the
    // standby's fill was sent: the grace, plus at most one scan.
    const market2 = marketOf();
    const net2 = await startFakeNet({ ledgerMs: 300, market: market2 });
    try {
      const grace = 10;
      const started = Date.now();
      const r = await runKeeper(net2, market2, { KEEPER_ROLE: "standby", PRIMARY_KEEPER: Keypair.random().publicKey(), STANDBY_GRACE_LEDGERS: String(grace) });
      const ms = Date.now() - started;
      assert.equal(r.code, 0, r.out);
      const wait = r.out.match(/fillable since ledger (\d+); sent at ledger (\d+)/);
      assert.ok(wait, r.out);
      assert.equal(net2.state.sent.length, 1, r.out);
      const since = Number(wait[1]);
      const sentAt = net2.state.sent[0].ledger;
      const ledgers = sentAt - since;
      assert.ok(ledgers >= grace, `sent ${ledgers} ledgers after it became fillable, before the grace of ${grace}`);
      assert.ok(ledgers <= grace + 3, `takeover took ${ledgers} ledgers for a grace of ${grace}`);
      t.diagnostic(`takeover: ${ledgers} ledgers for a grace of ${grace} (at 5 s per ledger about ${ledgers * 5} s); this run ${ms} ms with 300 ms ledgers`);
    } finally {
      await net2.close();
    }
  });
});
