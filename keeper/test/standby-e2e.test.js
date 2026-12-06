// End to end: the standby keeper's real process (keeper.js, unchanged, in a temporary copy, KEEPER_ROLE=standby)
// against the fake network on 127.0.0.1 (testing/fake-net.js) with one vault and one order that can fill. Nothing
// leaves the machine: a test network passphrase (no testnet defaults), keys made for the test, no Telegram, no price
// band (so no oracle and no exchange prices), no .env or testnet files.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { FAKE_PASSPHRASE, startFakeNet } from "../testing/fake-net.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const keeperDir = path.join(here, "..");
const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});
const cid = () => StrKey.encodeContract(crypto.randomBytes(32));
const U = 10_000_000n;

/** One vault with one order: sells 100 USDC for XLM at 0.2 USDC per XLM at most; the pool pays 10 XLM per USDC. */
const marketOf = (extra = {}) => ({ vault: cid(), usdc: cid(), xlm: cid(), rate: 10, orders: [{ amount: 100n * U, limit: 2_000_000n }], ...extra });

/**
 * Runs `node keeper.js <args>` in a temporary copy against `net` until it exits (killed after maxMs).
 * Resolves { code, out (its log), status (status.json or null), key (its keypair) }.
 */
function runKeeper(net, market, extraEnv = {}, args = ["--once"], maxMs = 60_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iora-standby-e2e-"));
  temps.push(dir);
  const run = path.join(dir, "keeper");
  fs.mkdirSync(run);
  for (const f of ["keeper.js", "lib.js", "package.json"]) fs.copyFileSync(path.join(keeperDir, f), path.join(run, f));
  fs.symlinkSync(path.join(keeperDir, "node_modules"), path.join(run, "node_modules"), "junction");
  const key = extraEnv.KEEPER_SECRET ? Keypair.fromSecret(extraEnv.KEEPER_SECRET) : Keypair.random();
  const env = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    NETWORK_PASSPHRASE: FAKE_PASSPHRASE,
    RPC_URL: net.rpcUrl,
    HORIZON_URL: net.horizonUrl,
    FACTORY: cid(),
    USDC: market ? market.usdc : cid(),
    XLM: market ? market.xlm : cid(),
    ROUTER: cid(),
    KEEPER_SECRET: key.secret(),
    KEEPER_WORKERS: "0",
    VENUE_MAX_DEVIATION_BPS: "0", // no price band: the fake network has no oracle
    CEX_PRICES: "0",
    RPC_TIMEOUT_MS: "1500",
    RPC_MAX_RPS: "50",
    LEDGER_SEC: "1",
    TX_POLL_MS: "250",
    ...extraEnv,
  };
  const child = spawn(process.execPath, ["keeper.js", ...args], { cwd: run, env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), maxMs);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      let status = null;
      try {
        status = JSON.parse(fs.readFileSync(path.join(run, "status.json"), "utf8"));
      } catch {}
      resolve({ code: signal ? signal : code, out, status, key });
    });
  });
}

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
});
