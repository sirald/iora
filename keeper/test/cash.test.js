// The Blend pool's cash (#1207 = "waiting for cash"): the pure pieces from lib.js, then keeper.js's real tryOrder and
// sendBatch in a sandbox, with a fake pool, fake routes and spies in place of the network. No network.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Address, Keypair, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import * as lib from "../lib.js";
import { BLEND_NO_CASH, CashBudget, CashWaitBoard, batchWorthSending, blendBorrowRate, blendCash, cashSizes, isCashShortage } from "../lib.js";

const U = 10_000_000n; // one token (7 decimals)
const R12 = 1_000_000_000_000n;
// Circle USDC on Iora's testnet pool, as queued for 2026-12-04 (util 65%, max_util 90%).
const QUEUED = { util: 6_500_000, max_util: 9_000_000, r_base: 500_000, r_one: 700_000, r_two: 1_200_000, r_three: 50_000_000, reactivity: 20, decimals: 7, index: 0 };
/** A reserve as get_reserve returns it (scValToNative), with b_rate = d_rate = 1 unless given. */
function reserve(supply, debt, { bRate = R12, dRate = R12, irMod = 10_000_000n, config = QUEUED } = {}) {
  return {
    config,
    data: { b_rate: bRate, b_supply: (supply * R12) / bRate, d_rate: dRate, d_supply: (debt * R12) / dRate, ir_mod: irMod, backstop_credit: 0n, last_time: 0n },
    scalar: U,
  };
}

describe("Blend cash (lib.js)", () => {
  test("the borrow rate follows Blend v2's curve (queued USDC config)", () => {
    assert.equal(blendBorrowRate(QUEUED, 6_500_000n, 10_000_000n), 1_200_000n); // 12% at util
    assert.equal(blendBorrowRate(QUEUED, 8_000_000n, 10_000_000n), 1_800_000n); // 18% at 80%
    assert.equal(blendBorrowRate(QUEUED, 9_800_000n, 10_000_000n), 32_400_000n); // 324% at 98% (r_three)
    assert.equal(blendBorrowRate(QUEUED, 6_500_000n, 5_000_000n), 600_000n); // ir_mod scales it below 95%
  });

  test("cash, utilization and the margin; the largest fill is a little under the harness edge", () => {
    // 10,000 supplied, 5,000 borrowed: the real contracts let at most cash - 0.0005 USDC out (studies/pool-utilization).
    const c = blendCash(reserve(10_000n * U, 5_000n * U), { aheadSec: 60 });
    assert.equal(c.cash, 5_000n * U);
    assert.equal(c.util, 5_000_000n);
    assert.ok(c.max <= 5_000n * U - 5_000n, `max ${c.max}`);
    // rounding 0.0005 + 60 s of interest at ~10% APR 0.001: the margin stays far below a cent
    assert.ok(c.margin > 5_000n && c.margin < 100_000n, `margin ${c.margin}`);
    // 98%: the interest above 95% is steep, the margin covers 60 s of it
    const hi = blendCash(reserve(10_000n * U, 9_800n * U), { aheadSec: 60 });
    assert.ok(hi.max < hi.cash && hi.cash - hi.max < U / 10n, `margin ${hi.margin}`);
    // all lent out, or more debt than supply (interest after a 100% pool): nothing can leave
    assert.equal(blendCash(reserve(10_000n * U, 10_000n * U)).max, 0n);
    const over = blendCash(reserve(10_000n * U, 10_001n * U));
    assert.equal(over.max, 0n);
    assert.equal(over.util, 10_000_000n);
    // b_rate above 1: supply and debt are rounded as Blend rounds them
    const r = blendCash(reserve(1_000n * U, 500n * U, { bRate: 1_100_000_000_000n, dRate: 1_200_000_000_000n }));
    assert.ok(r.cash > 499n * U && r.cash <= 500n * U, `cash ${r.cash}`);
  });

  test("only #1207 is a cash shortage", () => {
    assert.equal(BLEND_NO_CASH, 1207);
    assert.equal(isCashShortage(1207), true);
    for (const c of [8, 10, 13, 20, 1206, 1205, null, undefined]) assert.equal(isCashShortage(c), false);
  });

  test("sizes against the budget: what fits, led by the largest piece the budget allows", () => {
    const sizes = [1_000n, 500n, 250n, 125n]; // candidates(1000, floor 100, minFill 100)
    // the budget covers everything: unchanged
    assert.deepEqual(cashSizes(sizes, { remaining: 1_000n, minFill: 100n, budget: 5_000n }), sizes);
    // 700 of cash: the 700 piece first, then the sizes that fit
    assert.deepEqual(cashSizes(sizes, { remaining: 1_000n, minFill: 100n, budget: 700n }), [700n, 500n, 250n, 125n]);
    // 950 of cash: the piece must leave the minimum fill behind (1000 - 950 < 100), so 900
    assert.deepEqual(cashSizes(sizes, { remaining: 1_000n, minFill: 100n, budget: 950n }), [900n, 500n, 250n, 125n]);
    // below the minimum fill: nothing fits, the order waits for cash
    assert.deepEqual(cashSizes(sizes, { remaining: 1_000n, minFill: 100n, budget: 99n }), []);
    // the keeper's own floor applies to the piece too
    assert.deepEqual(cashSizes([1_000n], { remaining: 1_000n, minFill: 100n, floor: 300n, budget: 250n }), []);
    // what the vault holds idle is not withdrawn: 100 idle + 600 of cash covers a 700 piece
    assert.deepEqual(cashSizes(sizes, { remaining: 1_000n, minFill: 100n, budget: 600n, idle: 100n }), [700n, 500n, 250n, 125n]);
    // a scheduled part fills only whole
    assert.deepEqual(cashSizes([400n], { remaining: 400n, minFill: 400n, budget: 399n, whole: true }), []);
    assert.deepEqual(cashSizes([400n], { remaining: 400n, minFill: 400n, budget: 400n, whole: true }), [400n]);
  });

  test("the budget: reserve, release, settle; a read includes fills up to its ledger", () => {
    const b = new CashBudget();
    const k = "POOL|USDC";
    assert.equal(b.available(k), null);
    assert.equal(b.needsRead(k, 1), true);
    b.setRead(k, 1, 100, { max: 1_000n, cash: 1_005n, util: 9_000_000n });
    assert.equal(b.needsRead(k, 1), false);
    const t1 = b.reserve(k, 600n);
    assert.ok(t1);
    assert.equal(b.available(k), 400n);
    assert.equal(b.reserve(k, 401n), null); // does not fit any more
    const t2 = b.reserve(k, 400n);
    assert.equal(b.available(k), 0n);
    b.release(t2); // not sent
    assert.equal(b.available(k), 400n);
    b.settle(t1, 101, 1); // written in ledger 101: still taken until a read that includes it
    assert.equal(b.available(k), 400n);
    b.setRead(k, 2, 100, { max: 1_000n }); // a lagging read (ledger 100): the fill is not in it yet
    assert.equal(b.available(k), 400n);
    b.setRead(k, 3, 101, { max: 400n }); // the read includes the fill: counted once
    assert.equal(b.available(k), 400n);
    b.exhaust(k); // the chain said #1207
    assert.equal(b.available(k), 0n);
    assert.equal(b.reserve(k, 1n), null);
    b.setRead(k, 4, 102, { max: 400n }); // the next read lifts it
    assert.equal(b.available(k), 400n);
    // a fill with an unknown ledger stays counted until the read two scans later
    const t3 = b.reserve(k, 100n);
    b.settle(t3, null, 4);
    b.setRead(k, 5, 103, { max: 400n });
    assert.equal(b.available(k), 300n);
    b.setRead(k, 6, 104, { max: 400n });
    assert.equal(b.available(k), 400n);
  });

  test("parallel fills share one budget: together they never take more than the cash", async () => {
    const b = new CashBudget();
    const k = "POOL|XLM";
    b.setRead(k, 1, 50, { max: 1_000n });
    const sent = [];
    // eight lanes, each wants 300 and falls back to 150 (the next size), with waits in between as in the keeper
    const lane = async (i) => {
      for (const size of [300n, 150n]) {
        await new Promise((r) => setTimeout(r, (i * 7) % 5));
        const t = b.reserve(k, size);
        if (!t) continue;
        await new Promise((r) => setTimeout(r, 3));
        sent.push(size);
        b.settle(t, 51, 1);
        return;
      }
    };
    await Promise.all(Array.from({ length: 8 }, (_, i) => lane(i)));
    const total = sent.reduce((a, x) => a + x, 0n);
    assert.ok(total <= 1_000n, `sent ${total}`);
    assert.ok(total >= 900n, `the budget was not used: ${total}`); // at least 3 x 300 go out, and never more than 1,000
  });

  test("a batch is sent only if its simulation fills at least one order", () => {
    assert.equal(batchWorthSending([0n, 0n, 0n]), false);
    assert.equal(batchWorthSending([]), false);
    assert.equal(batchWorthSending(undefined), false);
    assert.equal(batchWorthSending([0n, 5n]), true);
    assert.equal(batchWorthSending(["0", "12"]), true);
    assert.equal(batchWorthSending([null, "x"]), false);
  });

  test("the wait board: status fields, expiry, one notice per episode and an OK when it is over", () => {
    const w = new CashWaitBoard({ expireMs: 60_000, noticeAfterMs: 60_000 });
    const info = { pool: "POOL", asset: "USDC_ADDR", symbol: "USDC", cash: 12n * U, util: 9_985_000n };
    const t0 = 1_000_000;
    w.mark("POOL|USDC_ADDR", info, "v1:0", 500n * U, t0);
    w.mark("POOL|USDC_ADDR", info, "v2:3", 250n * U, t0 + 1_000);
    const s = w.summary((v) => (Number(v) / 1e7).toFixed(4), t0 + 2_000)["POOL|USDC_ADDR"];
    assert.deepEqual(s, { pool: "POOL", asset: "USDC_ADDR", symbol: "USDC", orders: 2, amount: "750.0000", cash: "12.0000", util: "99.85%", since: new Date(t0).toISOString() });
    assert.equal(w.waiting("v1:0"), true);
    assert.deepEqual(w.notices(t0 + 30_000), []); // not long enough yet
    w.mark("POOL|USDC_ADDR", info, "v1:0", 500n * U, t0 + 50_000);
    w.mark("POOL|USDC_ADDR", info, "v2:3", 250n * U, t0 + 50_000);
    const n1 = w.notices(t0 + 61_000);
    assert.equal(n1.length, 1);
    assert.equal(n1[0].kind, "wait");
    assert.equal(n1[0].orders, 2);
    assert.equal(n1[0].amount, 750n * U);
    w.clear("v1:0"); // filled
    w.clear("v2:3");
    const n2 = w.notices(t0 + 70_000);
    assert.equal(n2.length, 1);
    assert.equal(n2[0].kind, "ok");
    assert.equal(n2[0].waitedMs, 70_000);
    assert.deepEqual(w.notices(t0 + 80_000), []); // said once
    assert.deepEqual(w.summary(String, t0 + 80_000), {});
    // an order not marked again for expireMs leaves by itself (its price moved, it was cancelled)
    w.mark("POOL|USDC_ADDR", info, "v3:1", 1n, t0 + 100_000);
    assert.deepEqual(Object.keys(w.summary(String, t0 + 150_000)), ["POOL|USDC_ADDR"]);
    assert.deepEqual(w.summary(String, t0 + 161_000), {});
  });
});

// ----- keeper.js's real tryOrder and sendBatch in a sandbox -----
const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "..", "keeper.js"), "utf8").replace(/\r\n/g, "\n");
const cut = (from, to) => {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, `keeper.js: ${from.slice(0, 40)}`);
  return src.slice(a, b);
};
const code = [
  cut("function candidates(", "const stats = {"),
  cut("function waiting(", "function priceNoteFor("), // waiting() and the pool's cash section
  cut("async function tryOrder(", "\n// ---------------------------------------------------------------------------\n// Crossing"),
  cut("async function sendBatch(items) {", "/** Creates the worker accounts"),
]
  .join("\n")
  .replace(/^(const|let) (\w+) = /gm, "var $2 = ");

const cid = () => StrKey.encodeContract(crypto.randomBytes(32));
const USDC = cid();
const XLM = cid();
const POOL = cid();
const BATCH = cid();

/**
 * pool: () => reserve (as get_reserve returns it); sim(method, args) answers write()'s simulation ({ ok, value } or
 * { code }); send(method, args) decides what the chain does with a sent transaction; resim answers read().
 */
function sandbox({ pool = () => reserve(10_000n * U, 9_000n * U), sim = () => ({ ok: true }), send = () => ({ ok: true }), resim = () => ({ ok: true }), venue = true, ledger = () => 100 } = {}) {
  const calls = { writes: [], sent: [], restKey: [], onchainFail: [], notify: [], record: [], reads: [], logs: [], reserveReads: 0 };
  const stuck = new Map();
  const write = async (contract, method, args, anySigner, opts = {}) => {
    const a = args.map((x) => (x && typeof x.toXDR === "function" ? scValToNative(x) : x));
    calls.writes.push({ contract, method, args: a });
    await new Promise((r) => setTimeout(r, 2)); // a network round trip
    const s = sim(method, a);
    if (s.code) return { ok: false, code: s.code, error: `HostError: Error(Contract, #${s.code})` };
    if (opts.accept && !opts.accept(s.value)) return { ok: false, skipped: true, value: s.value };
    calls.sent.push({ contract, method, args: a });
    const r = send(method, a);
    return r.ok ? { ok: true, fee: 1000n, hash: "h", value: s.value ?? 10n * U, ledger: ledger() + 1 } : { ok: false, onchain: true, charged: 50_000, hash: "f", error: "the transaction failed on the network" };
  };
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
    BATCH,
    FILLER: cid(),
    BPS: 10_000n,
    SCALE: U,
    VENUES: true,
    ROUTE_RETRIES: 2,
    SLIPPAGE_BPS: 50,
    FAIL_PAUSE_AFTER: 3,
    DCA_CLOCK_MARGIN_SEC: 6,
    SCAN_IDLE_SEC: 30,
    LOCAL_RECHECK_MS: 1_800_000,
    scanNo: 1,
    localSkips: 0,
    kp: Keypair.random(),
    u32: (n) => nativeToScVal(n, { type: "u32" }),
    i128: (n) => nativeToScVal(BigInt(n), { type: "i128" }),
    addrVal: (a) => a,
    errCode: (s) => (String(s).match(/#(\d+)/) ? Number(String(s).match(/#(\d+)/)[1]) : null),
    errText: (r) => (r.code ? `#${r.code}` : String(r.error)),
    fmt: (v) => (Number(BigInt(v)) / 1e7).toFixed(4),
    sym: (a) => ({ [USDC]: "USDC", [XLM]: "XLM" })[a] || "TOKEN",
    short: (a) => String(a).slice(0, 4),
    log: (l) => calls.logs.push(l),
    notify: async (text, opts) => {
      calls.notify.push({ text, opts });
      return true;
    },
    rpcLabelCtx: { run: (l, f) => f() },
    rpc: { Api: { isSimulationError: (s) => !!s.error } },
    scValToNative: (v) => v,
    readTx: (c, m, a) => ({ c, m, a }),
    server: {
      simulateTransaction: async (tx) => {
        if (tx.m !== "get_reserve") return { error: "unexpected" };
        calls.reserveReads++;
        return { latestLedger: ledger(), result: { retval: pool() } };
      },
    },
    read: async (contract, method, args) => {
      calls.reads.push(method);
      if (method === "balance") return { ok: true, value: 0n };
      const r = resim(method, args);
      return r.code ? { ok: false, code: r.code } : { ok: true };
    },
    write,
    fillOrder: (vault, id, fill, via, single) => single(),
    pair: async () => ({ v7: true, v5: true, v8: true, v10: true, v11: true, v13: true, pool: POOL, fees: {} }),
    scheduleOf: async () => null,
    localCheck: new Map(),
    localBest: async () => null,
    venueEst: async () => null,
    noteDistance: () => {},
    priceNoteFor: () => "the limit is not met",
    boardRoute: async () => null,
    bestRoute: async (fill) => ({ q: fill * 10n, via: null }), // 10 XLM per USDC: every limit below is met
    venueRoute: async (fill) => (venue ? { q: fill * 10n, route: "ROUTE", text: "the filler" } : null),
    bandNoteFor: () => null,
    impactBps: async () => 0n,
    minOut: (fill, limit) => (fill * U + limit - 1n) / limit,
    minFillFor: () => 1n,
    fillTraceCtx: { getStore: () => null },
    proximity: { far: new Set(), checked: new Set() },
    dirty: new Set(),
    schedules: new Map(),
    stats: { fills: 0, failures: 0, feesStroop: 0n, onchainFailures: 0, failedFeesStroop: 0n, lastError: null },
    stuck,
    routeMiss: new Map(),
    closed: new Set(),
    lastNote: new Map(),
    failGuard: { clear() {}, pausedUntil: () => 0, record: (k) => calls.record.push(k) },
    onchainFail: async (key) => calls.onchainFail.push(key),
    restKey: (key) => {
      // as keeper.js's restKey: the rest is recorded in `stuck`
      calls.restKey.push(key);
      const n = (stuck.get(key)?.n || 0) + 1;
      stuck.set(key, { n, until: 1 + Math.min(2 ** (n - 1), 60) });
      return Math.min(2 ** (n - 1), 60);
    },
    batchTxs: 0,
    batchFills: 0,
    batchOffUntil: 0,
    retryRoute: lib.retryRoute,
    STANDBY: false, // the primary keeper (standby.test.js covers the standby)
  });
  vm.runInContext(code, ctx);
  return { ctx, calls };
}

/** A USDC -> XLM order: sells `amount` USDC, at most 0.2 USDC per XLM (the routes above pay 0.1). */
const order = (id, amount, minFill = amount / 20n) => ({ id, sell: USDC, buy: XLM, amount_in: amount, filled_in: 0n, limit_price: 2_000_000n, min_fill: minFill, max_impact_bps: 10_000, expiry: BigInt(Math.floor(Date.now() / 1000) + 3600), trigger_price: 0n });
const amountOf = (w) => BigInt(w.args[2]);

describe("tryOrder against the pool's cash (keeper.js, sandbox)", () => {
  test("the cash covers part of the order: the fill is sized to it, one reserve read", async () => {
    // 10,000 supplied, 9,900 borrowed: 100 USDC of cash
    const { ctx, calls } = sandbox({ pool: () => reserve(10_000n * U, 9_900n * U) });
    assert.equal(await ctx.tryOrder(cid(), order(1, 500n * U)), "filled");
    assert.equal(calls.sent.length, 1);
    const got = amountOf(calls.sent[0]);
    assert.ok(got <= 100n * U && got > 99n * U, `filled ${got}`);
    assert.equal(calls.sent[0].method, "fill_via");
  });

  test("no allowed size fits: nothing is sent, the order waits for cash (no rest, no failure, no notice)", async () => {
    const { ctx, calls } = sandbox({ pool: () => reserve(10_000n * U, 9_990n * U) }); // 10 USDC < min_fill 25
    const v = cid();
    assert.equal(await ctx.tryOrder(v, order(2, 500n * U)), "waiting");
    assert.equal(calls.writes.length, 0);
    assert.deepEqual(calls.restKey, []);
    assert.deepEqual(calls.record, []);
    assert.equal(calls.notify.length, 0);
    assert.equal(ctx.cashWait.waiting(`${v}:2`), true);
    const s = ctx.cashWait.summary((x) => String(x))[`${POOL}|${USDC}`];
    assert.equal(s.orders, 1);
    assert.equal(s.symbol, "USDC");
    assert.equal(s.util, "99.90%");
    assert.ok(calls.logs.some((l) => /waiting for cash/.test(l)), calls.logs.join("\n"));
  });

  test("#1207 in the fill_via simulation: no route retry, no built-in route, no rest, no FailureGuard, no per-order notice", async () => {
    const { ctx, calls } = sandbox({ sim: (m) => (m === "fill_via" ? { code: 1207 } : { ok: true }) });
    const v = cid();
    assert.equal(await ctx.tryOrder(v, order(3, 100n * U)), "waiting");
    assert.deepEqual(calls.writes.map((w) => w.method), ["fill_via"]); // no fallback to execute
    assert.equal(ctx.routeMiss.size, 0);
    assert.deepEqual(calls.restKey, []);
    assert.deepEqual(calls.record, []);
    assert.deepEqual(calls.onchainFail, []);
    assert.ok(!calls.notify.some((n) => /Fill error/.test(n.text)));
    assert.equal(ctx.stats.failures, 0);
    assert.equal(ctx.cashWait.waiting(`${v}:3`), true);
    // the budget is spent for this scan: the next order does not try at all
    assert.equal(await ctx.tryOrder(cid(), order(4, 100n * U)), "waiting");
    assert.equal(calls.writes.length, 1);
  });

  test("#1207 in the execute simulation (the built-in route, and so the batch path) is handled the same way", async () => {
    const { ctx, calls } = sandbox({ venue: false, sim: (m) => (m === "execute" ? { code: 1207 } : { ok: true }) });
    assert.equal(await ctx.tryOrder(cid(), order(5, 100n * U)), "waiting");
    assert.deepEqual(calls.writes.map((w) => w.method), ["execute"]);
    assert.deepEqual(calls.restKey, []);
    assert.deepEqual(calls.record, []);
    assert.ok(!calls.notify.some((n) => /Fill error/.test(n.text)));
  });

  test("an on-chain failure that was a cash race does not count towards the 6 h pause", async () => {
    const { ctx, calls } = sandbox({ send: () => ({ ok: false }), resim: () => ({ code: 1207 }) });
    assert.equal(await ctx.tryOrder(cid(), order(6, 100n * U)), "waiting");
    assert.deepEqual(calls.onchainFail, []);
    assert.deepEqual(calls.restKey, []);
    assert.equal(ctx.stats.onchainFailures, 1); // it is still counted as a failure in the statistics
    assert.ok(calls.logs.some((l) => /failed ON CHAIN for lack of cash/.test(l)), calls.logs.join("\n"));
  });

  test("an on-chain failure for another reason keeps today's handling (FailureGuard and rest)", async () => {
    const { ctx, calls } = sandbox({ send: () => ({ ok: false }), resim: () => ({ ok: true }) });
    assert.equal(await ctx.tryOrder(cid(), order(7, 100n * U)), "error");
    assert.equal(calls.onchainFail.length, 1);
    assert.equal(calls.restKey.length, 1);
  });

  test("code 8 keeps today's handling: smaller sizes, then a rest; not a cash wait", async () => {
    const { ctx, calls } = sandbox({ venue: false, sim: (m) => (m === "execute" ? { code: 8 } : { ok: true }) });
    const v = cid();
    assert.equal(await ctx.tryOrder(v, order(8, 100n * U, 10n * U)), "waiting");
    assert.ok(calls.writes.length > 1, "smaller sizes were tried");
    assert.equal(calls.restKey.length, 1);
    assert.equal(ctx.cashWait.waiting(`${v}:8`), false);
  });

  test("two orders at once share the budget: what they send together stays within the cash", async () => {
    // 1,000 USDC of cash; two orders of 600
    const { ctx, calls } = sandbox({ pool: () => reserve(10_000n * U, 9_000n * U) });
    const res = await Promise.all([ctx.tryOrder(cid(), order(9, 600n * U, 30n * U)), ctx.tryOrder(cid(), order(10, 600n * U, 30n * U))]);
    const total = calls.sent.reduce((a, w) => a + amountOf(w), 0n);
    assert.ok(total <= 1_000n * U, `sent ${total}`);
    // the second one takes the largest piece the cash still covers (not just the next halving)
    assert.ok(total > 990n * U, `the cash was not used: ${total}`);
    assert.deepEqual(res.sort(), ["filled", "filled"]);
    assert.equal(calls.reserveReads, 1); // one reserve read for both: the same pool and token in one scan
  });

  test("a fill that went through keeps its cash taken until a read includes it", async () => {
    // The fake pool: a fill withdraws its amount from the supply; the borrower repays later.
    const st = { supply: 10_000n * U, debt: 9_000n * U };
    let ledger = 100;
    const { ctx, calls } = sandbox({
      pool: () => reserve(st.supply, st.debt),
      ledger: () => ledger,
      send: (m, a) => {
        st.supply -= BigInt(a[2]);
        return { ok: true };
      },
    });
    assert.equal(await ctx.tryOrder(cid(), order(11, 800n * U)), "filled");
    // same scan: the read is not repeated and still says 1,000; 800 of it are taken
    assert.equal(await ctx.tryOrder(cid(), order(12, 800n * U, 40n * U)), "filled");
    const second = amountOf(calls.sent[1]);
    assert.ok(second <= 200n * U && second > 199n * U, `second fill ${second}`);
    assert.equal(calls.reserveReads, 1);
    // the next scan reads the pool again (ledger 105, after both fills); the borrower has repaid 1,000 meanwhile.
    // The fills are in the read now and are not counted a second time: the new order fills.
    ctx.scanNo = 2;
    st.debt -= 1_000n * U;
    ledger = 105;
    assert.equal(await ctx.tryOrder(cid(), order(13, 900n * U)), "filled");
    assert.equal(calls.reserveReads, 2);
    assert.equal(amountOf(calls.sent[2]), 900n * U);
  });
});

describe("sendBatch (keeper.js, sandbox)", () => {
  const item = (calls, n) => {
    let resolved;
    const p = new Promise((r) => (resolved = r));
    return { vault: cid(), id: n, amount: 10n * U, via: null, single: async () => (calls.singles.push(n), { ok: false, code: 1207 }), resolve: resolved, p };
  };

  test("a batch whose simulation fills no order is not sent; the orders go alone", async () => {
    const { ctx, calls } = sandbox({ sim: (m) => (m === "fill_many" ? { ok: true, value: [0n, 0n] } : { ok: true }) });
    calls.singles = [];
    const items = [item(calls, 1), item(calls, 2)];
    await ctx.sendBatch(items);
    assert.equal(calls.sent.filter((w) => w.method === "fill_many").length, 0);
    assert.deepEqual(calls.singles.sort(), [1, 2]);
    assert.ok(calls.logs.some((l) => /not sent: its simulation fills none of them/.test(l)), calls.logs.join("\n"));
    const results = await Promise.all(items.map((i) => i.p));
    assert.deepEqual(results.map((r) => r.code), [1207, 1207]);
  });

  test("a batch that fills one of two is sent; the other goes alone", async () => {
    const { ctx, calls } = sandbox({ sim: (m) => (m === "fill_many" ? { ok: true, value: [5n * U, 0n] } : { ok: true }) });
    calls.singles = [];
    const items = [item(calls, 1), item(calls, 2)];
    await ctx.sendBatch(items);
    assert.equal(calls.sent.filter((w) => w.method === "fill_many").length, 1);
    assert.deepEqual(calls.singles, [2]);
    const [a] = await Promise.all(items.map((i) => i.p));
    assert.equal(a.ok, true);
    assert.equal(a.ledger, 101);
  });
});
