// The standby keeper (KEEPER_ROLE=standby) and fills lost to another keeper. First the pure pieces from lib.js, then
// keeper.js's real code (tryOrder, write, the crossing, the failure guard) in a sandbox, with a small fake chain in
// place of the network: one ledger number and the orders of two vaults. No network; the keys are made for the test.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import * as lib from "../lib.js";

const { GraceClock, RACE_LOST_CODES, orderMovedOn, roleSettings, statusName } = lib;
const U = 10_000_000n;

describe("the keeper's role (lib.js roleSettings)", () => {
  const own = Keypair.random().publicKey();
  const other = Keypair.random().publicKey();

  test("no KEEPER_ROLE: the primary, as before; it does not look at the standby settings", () => {
    const r = roleSettings({}, own);
    assert.deepEqual([r.ok, r.role, r.standby, r.warn], [true, "primary", false, null]);
    assert.equal(roleSettings({ KEEPER_ROLE: "Primary", STANDBY_GRACE_LEDGERS: "soon" }, own).ok, true);
    assert.equal(roleSettings({ PRIMARY_KEEPER: own }, own).warn, null); // the same settings file on both machines
  });

  test("a primary given another PRIMARY_KEEPER still runs as the primary, with a warning", () => {
    const r = roleSettings({ PRIMARY_KEEPER: other }, own);
    assert.deepEqual([r.ok, r.standby], [true, false]);
    assert.match(r.warn, /KEEPER_ROLE is not standby: this keeper runs as the primary/);
  });

  test("a standby: 12 ledgers of grace by default, or STANDBY_GRACE_LEDGERS (0 for a race drill)", () => {
    const r = roleSettings({ KEEPER_ROLE: "standby", PRIMARY_KEEPER: other }, own);
    assert.deepEqual([r.ok, r.role, r.standby, r.grace, r.primary], [true, "standby", true, 12, other]);
    assert.equal(roleSettings({ KEEPER_ROLE: " STANDBY ", PRIMARY_KEEPER: other, STANDBY_GRACE_LEDGERS: "0" }, own).grace, 0);
    assert.equal(roleSettings({ KEEPER_ROLE: "standby", PRIMARY_KEEPER: other, STANDBY_GRACE_LEDGERS: "30" }, own).grace, 30);
  });

  test("a standby refuses to start without PRIMARY_KEEPER, with the primary's own key, a bad address or a bad grace", () => {
    const refused = (cfg, re) => {
      const r = roleSettings(cfg, own, StrKey.isValidEd25519PublicKey);
      assert.equal(r.ok, false, JSON.stringify(cfg));
      assert.match(r.error, re);
    };
    refused({ KEEPER_ROLE: "standby" }, /needs PRIMARY_KEEPER/);
    refused({ KEEPER_ROLE: "standby", PRIMARY_KEEPER: own }, /this keeper's own address: a standby needs a key of its own/);
    refused({ KEEPER_ROLE: "standby", PRIMARY_KEEPER: "GABC" }, /not a valid G address/);
    refused({ KEEPER_ROLE: "standby", PRIMARY_KEEPER: `G${"A".repeat(55)}` }, /not a valid G address/); // the shape, a bad checksum
    refused({ KEEPER_ROLE: "standby", PRIMARY_KEEPER: other, STANDBY_GRACE_LEDGERS: "-1" }, /STANDBY_GRACE_LEDGERS/);
    refused({ KEEPER_ROLE: "standby", PRIMARY_KEEPER: other, STANDBY_GRACE_LEDGERS: "1.5" }, /STANDBY_GRACE_LEDGERS/);
    refused({ KEEPER_ROLE: "stanby", PRIMARY_KEEPER: other }, /not a role/); // a typo does not start a second primary
  });
});

describe("the grace clock (lib.js GraceClock)", () => {
  test("due once fillable for the whole grace, not a ledger before", () => {
    const c = new GraceClock({ grace: 12 });
    assert.deepEqual(c.see("v:1", 100), { due: false, since: 100, waited: 0, left: 12, at: 112, first: true });
    assert.equal(c.see("v:1", 100).first, false); // the same ledger again
    for (let l = 101; l < 112; l++) assert.equal(c.see("v:1", l).due, false);
    assert.deepEqual(c.see("v:1", 112), { due: true, since: 100, waited: 12, left: 0, at: 112, first: false });
    assert.equal(new GraceClock({ grace: 0 }).see("v:1", 100).due, true);
  });

  test("an order that changed (someone filled part of it, its next part moved) starts the clock again", () => {
    const c = new GraceClock({ grace: 3 });
    c.see("v:1", 100, "100/0");
    c.see("v:1", 102, "100/0");
    assert.deepEqual([c.see("v:1", 103, "100/40").due, c.see("v:1", 103, "100/40").since], [false, 103]);
  });

  test("not seen fillable for more than maxGap ledgers: the clock starts again; with --once (Infinity) it does not", () => {
    const c = new GraceClock({ grace: 12 }); // maxGap: 6
    c.see("v:1", 100);
    assert.equal(c.see("v:1", 106).since, 100);
    assert.equal(c.see("v:1", 113).since, 113);
    const once = new GraceClock({ grace: 12, maxGap: Infinity });
    once.see("v:1", 100);
    assert.equal(once.see("v:1", 112).due, true);
  });

  test("a lagging RPC's older ledger does not move the clock back; an unknown ledger is never due", () => {
    const c = new GraceClock({ grace: 3 });
    c.see("v:1", 100);
    c.see("v:1", 102);
    assert.equal(c.see("v:1", 101).waited, 2);
    assert.equal(c.see("v:1", 103).due, true);
    assert.equal(new GraceClock({ grace: 0 }).see("v:1", 0).due, false);
    assert.equal(new GraceClock({ grace: 0 }).see("v:1", NaN).due, false);
  });

  test("drop, latestSince, and the status summary (clocks unseen for longer than maxGap are left out)", () => {
    const c = new GraceClock({ grace: 12 });
    c.see("a:1", 100);
    c.see("b:2", 104);
    c.see("x:a:1|b:2", 103);
    assert.equal(c.latestSince(), 104);
    c.drop("b:2");
    assert.equal(c.size, 2);
    const s = c.summary(105, (k) => k.toUpperCase());
    assert.deepEqual(s, {
      count: 2,
      grace_ledgers: 12,
      longest: [
        { order: "A:1", since_ledger: 100, ledgers: 5 },
        { order: "X:A:1|B:2", since_ledger: 103, ledgers: 2 },
      ],
    });
    assert.equal(c.summary(109).count, 1); // a:1 was last seen 9 > 6 ledgers ago; the pair 6 ledgers ago
    assert.equal(c.summary(110).count, 0);
  });
});

describe("orders another keeper got to first (lib.js)", () => {
  const before = { id: 1, amount_in: 100n * U, filled_in: 0n, status: ["Open"] };
  test("gone, no longer open, filled further or changed; unchanged or unknown is not a race", () => {
    assert.match(orderMovedOn(before, null), /gone/);
    assert.match(orderMovedOn(before, { ...before, status: ["Filled"] }), /no longer open \(Filled\)/);
    assert.match(orderMovedOn(before, { ...before, status: { tag: "Cancelled" } }), /Cancelled/);
    assert.match(orderMovedOn(before, { ...before, filled_in: 40n * U }), /filled further/);
    assert.match(orderMovedOn(before, { ...before, amount_in: 200n * U }), /changed/);
    assert.equal(orderMovedOn(before, { ...before }), null);
    assert.equal(orderMovedOn(before, undefined), null);
    assert.equal(orderMovedOn(before, { status: "Open" }), null); // amounts unknown
  });

  test("the race codes are OrderNotFound, OrderNotOpen, FillTooLarge and TooEarly; status names in every SDK shape", () => {
    assert.deepEqual([...RACE_LOST_CODES], [3, 4, 7, 31]);
    assert.deepEqual([statusName(["Open"]), statusName({ tag: "Filled" }), statusName("Cancelled")], ["Open", "Filled", "Cancelled"]);
  });
});

// ----- keeper.js's real code in a sandbox -----
const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "..", "keeper.js"), "utf8").replace(/\r\n/g, "\n");
const cut = (from, to) => {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, `keeper.js: ${from.slice(0, 40)}`);
  return src.slice(a, b);
};
/** One top-level function of keeper.js, from its first line to the closing brace at column 0. */
const fnSource = (head) => cut(head, "\n}\n") + "\n}\n";
const code = [
  cut("const ERR = {", "\nconst sleep = "),
  fnSource("function errCode("),
  fnSource("function errText("),
  fnSource("function write("),
  fnSource("async function holdFirst("),
  cut("function candidates(", "const stats = {"),
  cut("async function onchainFail(", "function waiting("), // the real failure guard path and rest
  cut("function waiting(", "function priceNoteFor("), // waiting(), the pool's cash, races and the standby's grace
  cut("async function tryOrder(", "\n// ---------------------------------------------------------------------------\n// Crossing"),
  cut("/** A fill size the contract accepts", "/** The failure-guard key"), // fillAllowed, crossAmounts, tryCross, crossNow
  cut("const crossKey = ", "\n\n/** Looks for opposite orders"),
]
  .join("\n")
  .replace(/^(const|let) (\w+) = /gm, "var $2 = ");

const cid = () => StrKey.encodeContract(crypto.randomBytes(32));
const USDC = cid();
const XLM = cid();
const V = cid(); // the vault of the pool-pass tests
const W = cid(); // a second vault, for crosses
const FILL_METHODS = ["execute", "fill_via", "cross"];

/**
 * The fake chain: a ledger number and the orders of the vaults. A fill simulates fine while its order is open, the
 * fill fits, a stop order's trigger has come, a scheduled part is due and the price (`rate`) meets the limit;
 * `submit` writes it on chain. `rival`: another keeper's fill of the same ledger, written just before ours.
 */
function makeChain() {
  const ch = { ledger: 100, orders: new Map(), schedules: new Map(), rate: 10n, triggered: false, rival: null, failNext: false, sent: [], sims: 0 };
  const nowSec = () => Math.floor(Date.now() / 1000);
  const get = (vault, id) => ch.orders.get(`${vault}:${id}`);
  ch.place = (id, amount, { vault = V, minFill = amount / 20n, trigger = 0n, sell = USDC, buy = XLM, limit = 2_000_000n } = {}) => {
    const o = { sell, buy, amount_in: amount, filled_in: 0n, limit_price: limit, min_fill: minFill, max_impact_bps: 10_000, expiry: BigInt(nowSec() + 3600), trigger_price: trigger, status: ["Open"] };
    ch.orders.set(`${vault}:${id}`, o);
    return o;
  };
  /** The copy the keeper holds (as ordersToCheck keeps it). */
  ch.copy = (id, vault = V) => ({ id, ...get(vault, id) });
  /** Someone else fills `amount` of the order (all that is left by default). */
  ch.fillByOther = (id, amount = null, vault = V) => {
    const o = get(vault, id);
    o.filled_in += amount ?? o.amount_in - o.filled_in;
    const s = ch.schedules.get(`${vault}:${id}`);
    if (s) {
      s.next = nowSec() + 3600; // the scheduled part filled: the next one is due later
      if (o.filled_in < o.amount_in + s.part) o.amount_in += s.part; // the order holds the next part
    }
    if (o.filled_in >= o.amount_in) o.status = ["Filled"];
  };
  const check = (vault, id, amount) => {
    const o = get(vault, id);
    if (!o) return 3;
    if (statusName(o.status) !== "Open") return 4;
    if (amount > o.amount_in - o.filled_in) return 7;
    const s = ch.schedules.get(`${vault}:${id}`);
    if (s && s.next > nowSec()) return 31;
    if (o.trigger_price > 0n && !ch.triggered) return 16;
    if (ch.rate * amount < (amount * U) / o.limit_price) return 8;
    return 0;
  };
  const codeOf = (contract, method, a) => {
    if (method !== "cross") return check(contract, a[1], a[2]);
    return check(contract, a[1], a[2]) || check(Address.fromScVal(a[3]).toString(), a[4], a[5]);
  };
  ch.simulate = (tx) => {
    ch.sims++;
    if (!FILL_METHODS.includes(tx.m)) return { error: "HostError: Error(Contract, #1)", latestLedger: ch.ledger };
    const c = codeOf(tx.c, tx.m, tx.a);
    return c ? { error: `HostError: Error(Contract, #${c})`, latestLedger: ch.ledger } : { latestLedger: ch.ledger, result: { retval: 10n * U, auth: [] } };
  };
  ch.read = (contract, method, a) => {
    if (method === "get_order") {
      const o = get(contract, a[0]);
      return o ? { ok: true, value: { ...o } } : { ok: false, code: 3, error: "HostError: Error(Contract, #3)" };
    }
    if (FILL_METHODS.includes(method)) {
      const c = codeOf(contract, method, a);
      return c ? { ok: false, code: c, error: `HostError: Error(Contract, #${c})` } : { ok: true, value: 10n * U };
    }
    return { ok: false, code: 1, error: "HostError: Error(Contract, #1)" };
  };
  ch.submit = (tx) => {
    ch.sent.push({ contract: tx.c, method: tx.m, args: tx.a });
    if (ch.rival) {
      const r = ch.rival;
      ch.rival = null;
      r();
    }
    const failed = codeOf(tx.c, tx.m, tx.a) || ch.failNext;
    ch.failNext = false;
    if (failed) return { ok: false, onchain: true, charged: 50_000, fee: 50_000n, hash: "f", ledger: ch.ledger + 1, error: "the transaction failed on the network (txFailed)" };
    if (tx.m === "cross") {
      get(tx.c, tx.a[1]).filled_in += tx.a[2];
      get(Address.fromScVal(tx.a[3]).toString(), tx.a[4]).filled_in += tx.a[5];
    } else ch.fillByOther(tx.a[1], tx.a[2], tx.c);
    return { ok: true, fee: 1000n, hash: "h", value: 10n * U, ledger: ch.ledger + 1 };
  };
  return ch;
}

/** keeper.js's code above with the fake chain in place of the network. standby: the role; grace: its ledgers. */
function sandbox({ standby = true, grace = 3, venue = true } = {}) {
  const chain = makeChain();
  const calls = { logs: [], notify: [], liveTx: 0 };
  const kp = Keypair.random();
  const ctx = vm.createContext({
    ...lib,
    Address,
    xdr,
    Date,
    Math,
    Number,
    BigInt,
    Promise,
    Map,
    Set,
    String,
    cfg: {},
    USDC,
    XLM,
    FILLER: cid(),
    BPS: 10_000n,
    SCALE: U,
    VENUES: venue,
    ROUTE_RETRIES: 2,
    SLIPPAGE_BPS: 50,
    FAIL_PAUSE_AFTER: 3,
    DCA_CLOCK_MARGIN_SEC: 6,
    SCAN_IDLE_SEC: 30,
    LOCAL_RECHECK_MS: 1_800_000,
    scanNo: 1,
    localSkips: 0,
    kp,
    // the network: write() and its free pre-check (readAt) simulate on the fake chain; submit() writes there
    signers: [{ kp }],
    freeSigner: () => ({ kp }),
    serialized: (fn, s) => fn(s.kp),
    feeBudget: { blockReason: () => null },
    budgetHit() {},
    liveTx: async (c, m, a) => {
      calls.liveTx++; // the account read and the real transaction
      return { c, m, a };
    },
    readTx: (c, m, a) => ({ c, m, a }),
    padSim: (s) => s,
    usedSeq: new Map(),
    rpc: { Api: { isSimulationError: (s) => !!s.error }, assembleTransaction: (tx) => ({ build: () => tx }) },
    server: { simulateTransaction: async (tx) => chain.simulate(tx) },
    submit: async (tx) => chain.submit(tx),
    read: async (c, m, a) => chain.read(c, m, a),
    rpcLabelCtx: { run: (l, f) => f() },
    fillTraceCtx: { getStore: () => null },
    scValToNative: (v) => v,
    u32: (n) => n,
    i128: (n) => BigInt(n),
    addrVal: (a) => a,
    fmt: (v) => (Number(BigInt(v)) / 1e7).toFixed(4),
    sym: (a) => ({ [USDC]: "USDC", [XLM]: "XLM" })[a] || "TOKEN",
    short: (a) => String(a).slice(0, 4),
    log: (l) => calls.logs.push(l),
    notify: async (text, opts) => {
      calls.notify.push({ text, opts });
      return true;
    },
    // the pool pass around the fill: a v13 vault, no Blend pool; quotes at `chain.rate` XLM per USDC
    pair: async () => ({ v7: true, v5: true, v8: true, v10: true, v11: true, v13: true, pool: null, fees: {} }),
    scheduleOf: async (vault, id) => {
      const s = chain.schedules.get(`${vault}:${id}`);
      return s ? { ...s } : null;
    },
    localCheck: new Map(),
    localBest: async () => null,
    venueEst: async () => null,
    noteDistance: () => {},
    priceNoteFor: () => "the limit is not met",
    boardRoute: async () => null,
    bestRoute: async (fill) => ({ q: fill * chain.rate, via: null }),
    venueRoute: async (fill) => (venue ? { q: fill * chain.rate, route: "ROUTE", text: "the filler" } : null),
    bandNoteFor: () => null,
    impactBps: async () => 0n,
    minOut: (fill, limit) => (fill * U + limit - 1n) / limit,
    minFillFor: () => 1n,
    fillOrder: (vault, id, fill, via, single) => single(),
    proximity: { far: new Set(), checked: new Set() },
    dirty: new Set(),
    schedules: new Map(),
    stats: { fills: 0, failures: 0, feesStroop: 0n, onchainFailures: 0, failedFeesStroop: 0n, racesLost: 0, lastError: null },
    stuck: new Map(),
    routeMiss: new Map(),
    closed: new Set(),
    lastNote: new Map(),
    failGuard: new lib.FailureGuard({ threshold: 3, pauseMs: 6 * 3600_000 }),
    // crossing: no price band and no pool quote (the middle of the two limits)
    BAND_ON: false,
    VENUE_MAX_DEVIATION_BPS: 0,
    VENUE_REQUIRE_ORACLE: false,
    PRICE_ORACLE: "",
    quote: async () => null,
    crossFills: 0,
    crossedNow: new Set(),
    // the role
    STANDBY: standby,
    GRACE_LEDGERS: standby ? grace : 0,
    PRIMARY_KEEPER: Keypair.random().publicKey(),
    graceClock: new GraceClock({ grace: standby ? grace : 0 }),
    standbyFills: 0,
    ledgerWatch: { seq: 0 },
    latestCache: { seq: 0 },
  });
  vm.runInContext(code, ctx);
  return { ctx, chain, calls };
}

/** Runs tryOrder at each ledger in turn (the keeper's copy read again each time); the results. */
async function atLedgers(ctx, chain, ledgers, id = 1) {
  const out = [];
  for (const l of ledgers) {
    chain.ledger = l;
    out.push(await ctx.tryOrder(V, chain.copy(id)));
  }
  return out;
}

describe("the standby keeper's grace (keeper.js tryOrder and write, sandbox)", () => {
  test("nothing is sent before the grace is over; then the fill goes, once, with a notice that the primary was late", async () => {
    const { ctx, chain, calls } = sandbox({ grace: 3 });
    chain.place(1, 100n * U);
    assert.deepEqual(await atLedgers(ctx, chain, [100, 101, 102]), ["grace", "grace", "grace"]);
    assert.equal(chain.sent.length, 0);
    assert.equal(calls.liveTx, 0, "while it waits: free reads only (no account read, no transaction)");
    const said = calls.logs.filter((l) => /grace waiting/.test(l));
    assert.equal(said.length, 1, calls.logs.join("\n")); // once per wait
    assert.match(said[0], /grace waiting \(standby\): fillable since ledger 100; sent at ledger 103/);
    assert.deepEqual(await atLedgers(ctx, chain, [103]), ["filled"]);
    assert.equal(chain.sent.length, 1);
    assert.equal(chain.sent[0].method, "fill_via");
    assert.equal(ctx.standbyFills, 1);
    assert.equal(ctx.graceClock.size, 0);
    assert.ok(calls.logs.some((l) => /STANDBY FILL .* it had been fillable for 4 ledgers/.test(l)), calls.logs.join("\n"));
    const notice = calls.notify.find((n) => n.opts && n.opts.topic === "standby-fill");
    assert.ok(notice, "the standby notice");
    assert.equal(notice.opts.everySec, 3600); // at most hourly
    assert.match(notice.text, /The standby keeper filled .* the primary keeper .* is late or has stopped/);
  });

  test("the vault's built-in route (execute) waits for the grace the same way", async () => {
    const { ctx, chain } = sandbox({ grace: 2, venue: false });
    chain.place(1, 100n * U);
    assert.deepEqual(await atLedgers(ctx, chain, [100, 101, 102]), ["grace", "grace", "filled"]);
    assert.deepEqual(chain.sent.map((s) => s.method), ["execute"]);
  });

  test("filled by someone else during the grace: nothing is sent", async () => {
    const { ctx, chain, calls } = sandbox({ grace: 3 });
    chain.place(1, 100n * U);
    const copy = chain.copy(1);
    assert.deepEqual(await atLedgers(ctx, chain, [100, 101]), ["grace", "grace"]);
    chain.fillByOther(1); // the primary keeper fills it
    chain.ledger = 103;
    assert.equal(await ctx.tryOrder(V, copy), "closed"); // the copy is stale; the free pre-check says OrderNotOpen
    assert.equal(chain.sent.length, 0);
    assert.equal(ctx.graceClock.size, 0);
    assert.equal(ctx.standbyFills, 0);
    assert.ok(!calls.notify.some((n) => n.opts && n.opts.topic === "standby-fill"));
  });

  test("part of it filled by someone else during the grace: the clock starts again from the changed order", async () => {
    const { ctx, chain } = sandbox({ grace: 3 });
    chain.place(1, 100n * U);
    assert.deepEqual(await atLedgers(ctx, chain, [100, 101]), ["grace", "grace"]);
    chain.fillByOther(1, 40n * U); // the primary keeper fills a piece
    assert.deepEqual(await atLedgers(ctx, chain, [103, 104, 105]), ["grace", "grace", "grace"]);
    assert.equal(chain.sent.length, 0);
    assert.deepEqual(await atLedgers(ctx, chain, [106]), ["filled"]);
    assert.equal(chain.sent[0].args[2], 60n * U); // what was left
  });

  test("no longer fillable on the way (the price moved): the clock starts again when it is", async () => {
    const { ctx, chain } = sandbox({ grace: 3 });
    chain.place(1, 100n * U);
    assert.deepEqual(await atLedgers(ctx, chain, [100]), ["grace"]);
    chain.rate = 1n; // 1 XLM per USDC: the limit (5) is not met
    assert.deepEqual(await atLedgers(ctx, chain, [101]), ["waiting"]);
    chain.rate = 10n;
    assert.deepEqual(await atLedgers(ctx, chain, [102, 103, 104]), ["grace", "grace", "grace"]); // not due at 103
    assert.deepEqual(await atLedgers(ctx, chain, [105]), ["filled"]);
  });

  test("a stop order: the grace counts from the trigger", async () => {
    const { ctx, chain } = sandbox({ grace: 2 });
    chain.place(1, 100n * U, { trigger: 5n });
    assert.deepEqual(await atLedgers(ctx, chain, [100, 101, 102]), ["waiting", "waiting", "waiting"]);
    assert.equal(ctx.graceClock.size, 0);
    chain.triggered = true;
    assert.deepEqual(await atLedgers(ctx, chain, [103, 104, 105]), ["grace", "grace", "filled"]);
  });

  test("a scheduled (DCA) part: the grace counts from when the part is due", async () => {
    const { ctx, chain } = sandbox({ grace: 2 });
    chain.place(1, 10n * U, { minFill: 10n * U });
    const now = Math.floor(Date.now() / 1000);
    chain.schedules.set(`${V}:1`, { every: 3600, part: 10n * U, fills: 5, done: 0, next: now + 600 });
    assert.deepEqual(await atLedgers(ctx, chain, [100, 101]), ["waiting", "waiting"]); // not due
    assert.equal(chain.sims, 0);
    chain.schedules.get(`${V}:1`).next = now - 60; // due now
    assert.deepEqual(await atLedgers(ctx, chain, [102, 103, 104]), ["grace", "grace", "filled"]);
  });

  test("the primary keeper does not wait: it sends at once, as before", async () => {
    const { ctx, chain, calls } = sandbox({ standby: false });
    chain.place(1, 100n * U);
    assert.deepEqual(await atLedgers(ctx, chain, [100]), ["filled"]);
    assert.equal(chain.sent.length, 1);
    assert.equal(chain.sims, 1); // one simulation, right before signing: no pre-check
    assert.equal(ctx.graceClock.size, 0);
    assert.ok(!calls.notify.some((n) => n.opts && n.opts.topic === "standby-fill"));
  });
});

describe("a fill another keeper got in first (keeper.js, sandbox): not counted towards the pause", () => {
  for (const standby of [false, true]) {
    const role = standby ? "standby" : "primary";
    test(`${role}: the order filled by someone else in the same ledger is a lost race; no FailureGuard count, no rest`, async () => {
      const { ctx, chain, calls } = sandbox({ standby, grace: 0 });
      chain.place(1, 100n * U);
      chain.rival = () => chain.fillByOther(1);
      chain.ledger = 100;
      assert.equal(await ctx.tryOrder(V, chain.copy(1)), "raced");
      assert.equal(chain.sent.length, 1);
      assert.equal(ctx.failGuard.map.size, 0);
      assert.equal(ctx.stuck.size, 0);
      assert.deepEqual([ctx.stats.racesLost, ctx.stats.onchainFailures], [1, 1]);
      assert.ok(ctx.dirty.has(V));
      assert.ok(calls.logs.some((l) => /failed ON CHAIN: filled by someone else first \(its simulation now says OrderNotOpen; fee paid 0\.0050 XLM, tx=f\); not counted towards a pause/.test(l)), calls.logs.join("\n"));
    });
  }

  test("three lost races in a row on one order (pieces taken by someone else): never paused", async () => {
    const { ctx, chain } = sandbox({ standby: false });
    chain.place(1, 300n * U, { minFill: 50n * U });
    for (let i = 0; i < 3; i++) {
      chain.rival = () => chain.fillByOther(1, 100n * U); // our fill is the whole rest: FillTooLarge, then OrderNotOpen
      chain.ledger = 100 + i;
      assert.equal(await ctx.tryOrder(V, chain.copy(1)), "raced");
    }
    assert.equal(ctx.failGuard.pausedUntil(`${V}:1`), 0);
    assert.equal(ctx.failGuard.map.size, 0);
    assert.equal(ctx.stats.racesLost, 3);
  });

  test("an on-chain failure with the order unchanged is still a real failure (FailureGuard and rest, as before)", async () => {
    const { ctx, chain, calls } = sandbox({ standby: false });
    chain.place(1, 100n * U);
    chain.failNext = true;
    assert.equal(await ctx.tryOrder(V, chain.copy(1)), "error");
    assert.equal(ctx.failGuard.map.get(`${V}:1`).n, 1);
    assert.ok(ctx.stuck.has(`${V}:1`));
    assert.equal(ctx.stats.racesLost, 0);
    assert.ok(calls.logs.some((l) => /failed ON CHAIN \(1\/3, fee paid/.test(l)), calls.logs.join("\n"));
  });

  test("a scheduled part filled by someone else first (TooEarly) is a lost race", async () => {
    const { ctx, chain } = sandbox({ standby: false, venue: false });
    chain.place(1, 10n * U, { minFill: 10n * U });
    chain.schedules.set(`${V}:1`, { every: 3600, part: 10n * U, fills: 5, done: 0, next: Math.floor(Date.now() / 1000) - 60 });
    chain.rival = () => chain.fillByOther(1);
    assert.equal(await ctx.tryOrder(V, chain.copy(1)), "raced");
    assert.equal(ctx.failGuard.map.size, 0);
  });

  test("raceLost: the order read again decides when the fill's simulation does not", async () => {
    const { ctx, chain } = sandbox({ standby: false });
    chain.place(1, 300n * U, { minFill: 10n * U });
    const before = chain.copy(1);
    const args = [null, 1, 100n * U, null];
    chain.fillByOther(1, 10n * U); // a piece filled by someone else ...
    chain.rate = 1n; // ... and the price moved: the simulation fails for the price (LimitNotMet), not a race code
    assert.equal(await ctx.raceLost(V, "execute", args, [[V, before]]), "the order was filled further");
    assert.equal(await ctx.raceLost(V, "execute", args, [[V, chain.copy(1)]]), null); // unchanged since the copy: real
    chain.orders.delete(`${V}:1`);
    assert.equal(await ctx.raceLost(V, "execute", args, [[V, before]]), "its simulation now says OrderNotFound");
    ctx.read = async () => {
      throw new Error("network down");
    };
    assert.equal(await ctx.raceLost(V, "execute", args, [[V, before]]), null); // cannot tell: counted as before
  });
});

describe("crossing pairs (keeper.js tryCross, sandbox)", () => {
  const S = U;
  /** Order 1 of V sells 150 USDC for XLM (at most 2 per XLM); order 1 of W sells 100 XLM for USDC (at least 1). */
  function pairOf(chain) {
    chain.place(1, 150n * U, { vault: V, sell: USDC, buy: XLM, limit: 2n * S, minFill: 150n * U });
    chain.place(1, 100n * U, { vault: W, sell: XLM, buy: USDC, limit: S, minFill: 100n * U });
    const side = (vault, tin, tout) => {
      const o = chain.copy(1, vault);
      return { vault, o, key: `${vault}:1`, tin, tout, remaining: o.amount_in - o.filled_in, limit: o.limit_price, minFill: o.min_fill, fees: {} };
    };
    return () => [side(V, USDC, XLM), side(W, XLM, USDC)];
  }

  test("standby: a pair that can cross waits for the grace, then goes", async () => {
    const { ctx, chain, calls } = sandbox({ grace: 2 });
    const sides = pairOf(chain);
    const res = [];
    for (const l of [100, 101, 102]) {
      chain.ledger = l;
      res.push(await ctx.tryCross(...sides()));
    }
    assert.deepEqual(res, ["grace", "grace", "crossed"]);
    assert.deepEqual(chain.sent.map((s) => s.method), ["cross"]);
    assert.equal(calls.logs.filter((l) => /grace waiting \(standby\): can go since ledger 100/.test(l)).length, 1);
    assert.equal(ctx.standbyFills, 1);
    assert.equal(ctx.graceClock.size, 0);
  });

  test("standby: one side filled by someone else during the grace: nothing is sent", async () => {
    const { ctx, chain } = sandbox({ grace: 2 });
    const sides = pairOf(chain);
    chain.ledger = 100;
    const [a, b] = sides();
    assert.equal(await ctx.tryCross(a, b), "grace");
    chain.fillByOther(1, null, W);
    chain.ledger = 102;
    assert.equal(await ctx.tryCross(a, b), "no"); // the stale copies; the pre-check says OrderNotOpen
    assert.equal(chain.sent.length, 0);
    assert.equal(ctx.graceClock.size, 0);
  });

  test("a cross that lost the race on chain: no pause and no rest for the pair", async () => {
    const { ctx, chain, calls } = sandbox({ standby: false });
    const sides = pairOf(chain);
    chain.rival = () => chain.fillByOther(1, null, V);
    assert.equal(await ctx.tryCross(...sides()), "no");
    assert.equal(chain.sent.length, 1);
    assert.equal(ctx.failGuard.map.size, 0);
    assert.equal(ctx.stuck.size, 0);
    assert.equal(ctx.stats.racesLost, 1);
    assert.ok(calls.logs.some((l) => /^cross .* failed ON CHAIN: filled by someone else first/.test(l)), calls.logs.join("\n"));
  });
});
