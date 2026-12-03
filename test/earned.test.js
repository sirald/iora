import { test } from "node:test";
import assert from "node:assert/strict";
import { dayFmt, earnedTotals, orderLives, waitFmt, waitInterest, waitSpan } from "../src/earned.js";

const U = 10_000_000n;
const DAY = 86400;
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);

test("order lives: placed, each fill (amount sold) and the end, from the vault's events", () => {
  const lives = orderLives([
    { name: "deposited", id: "CABC", ts: 50, data: { amount: 10n } },
    { name: "order_placed", id: 3, ts: 100, data: { amount_in: 100n * U } },
    { name: "order_filled", id: 3, ts: 200, data: { amount_in: 40n * U, amount_out: 1n } },
    { name: "order_placed", id: 4, ts: 150, data: {} },
    { name: "order_filled", id: 3, ts: 300, data: { amount_in: 60n * U, amount_out: 1n } },
    { name: "order_cancelled", id: 4, ts: 400, data: { remaining: 5n } },
    { name: "order_filled", id: 9, ts: 0, data: { amount_in: 1n } }, // no time: left out
  ]);
  assert.deepEqual([...lives.keys()].sort(), [3, 4]);
  assert.deepEqual(lives.get(3), { placed: 100, ended: 300, fills: [{ ts: 200, amount: 40n * U }, { ts: 300, amount: 60n * U }] });
  assert.deepEqual(lives.get(4), { placed: 150, ended: 400, fills: [] });
});

test("waiting interest: amount x today's rate x time, from placing to the fill", () => {
  const w = waitInterest({ amountIn: 100n * U, filledIn: 100n * U, open: false }, { placed: 0, ended: 365 * DAY, fills: [{ ts: 365 * DAY, amount: 100n * U }] }, 0.06, 999 * DAY);
  close(w.est, 6); // 100 USDC for a year at 6%
  assert.equal(w.perDay, 0); // a filled order earns nothing more
  assert.equal(w.secs, 365 * DAY);
});

test("waiting interest: each partial fill makes the waiting amount smaller", () => {
  // 100 waits 10 days, 40 fills, 60 waits 20 more days, then fills
  const life = { placed: 0, ended: 30 * DAY, fills: [{ ts: 10 * DAY, amount: 40n * U }, { ts: 30 * DAY, amount: 60n * U }] };
  const w = waitInterest({ amountIn: 100n * U, filledIn: 100n * U, open: false }, life, 0.0365, 0);
  close(w.est, 100 * 0.0001 * 10 + 60 * 0.0001 * 20); // 0.0365 a year = 0.0001 a day
  // the same order still open on day 20 (after the first fill): 100 x 10 days + 60 x 10 days, 60 per day from now on
  const open = waitInterest({ amountIn: 100n * U, filledIn: 40n * U, open: true }, { placed: 0, ended: 10 * DAY, fills: life.fills.slice(0, 1) }, 0.0365, 20 * DAY);
  close(open.est, 100 * 0.0001 * 10 + 60 * 0.0001 * 10);
  close(open.perDay, 60 * 0.0001);
});

test("waiting interest: a cancelled order earns until it is cancelled; the partly filled part less", () => {
  const life = { placed: 0, ended: 4 * DAY, fills: [{ ts: 1 * DAY, amount: 50n * U }] };
  const w = waitInterest({ amountIn: 100n * U, filledIn: 50n * U, open: false }, life, 0.0365, 99 * DAY);
  close(w.est, 100 * 0.0001 * 1 + 50 * 0.0001 * 3);
});

test("waiting interest: a DCA order keeps one part waiting at a time", () => {
  const life = { placed: 0, ended: 10 * DAY, fills: [{ ts: 5 * DAY, amount: 10n * U }, { ts: 10 * DAY, amount: 10n * U }] };
  const w = waitInterest({ amountIn: 30n * U, filledIn: 20n * U, open: true, part: 10n * U }, life, 0.0365, 12 * DAY);
  close(w.est, 10 * 0.0001 * 12);
  close(w.perDay, 10 * 0.0001);
});

test("waiting interest: no rate (a coin that is not on Blend) gives nothing, never a number", () => {
  assert.equal(waitInterest({ amountIn: 1n * U, filledIn: 0n, open: true }, { placed: 0, ended: null, fills: [] }, null, DAY), null);
  assert.equal(waitInterest({ amountIn: 1n * U, filledIn: 0n, open: true }, { placed: 0, ended: null, fills: [] }, undefined, DAY), null);
});

test("waiting interest: without the start time only the open order's rate per day is known", () => {
  assert.deepEqual(waitInterest({ amountIn: 365n * U, filledIn: 0n, open: true }, undefined, 0.01, DAY), { est: null, perDay: 0.01, secs: null });
  assert.deepEqual(waitInterest({ amountIn: 365n * U, filledIn: 365n * U, open: false }, { placed: null, ended: 5, fills: [] }, 0.01, DAY), { est: null, perDay: 0, secs: null });
});

test("waiting interest: an open order counts until now; a fill after the end does not count", () => {
  const w = waitInterest({ amountIn: 10n * U, filledIn: 0n, open: true }, { placed: 100, ended: null, fills: [] }, 0.0365, 100 + 2 * DAY);
  close(w.est, 10 * 0.0001 * 2);
  assert.equal(w.secs, 2 * DAY);
  const early = waitInterest({ amountIn: 10n * U, filledIn: 10n * U, open: false }, { placed: 0, ended: DAY, fills: [{ ts: 2 * DAY, amount: 10n * U }] }, 0.0365, 9 * DAY);
  close(early.est, 10 * 0.0001 * 1);
});

test("totals: interest per coin, over every market and both directions; coins off Blend earn nothing", () => {
  const USDC = "USDC", XLM = "XLM", BTC = "iBTC";
  const apr = { USDC: 0.0365, XLM: 0.000365 };
  const rows = [
    // buy XLM with USDC: 100 USDC waited 10 days, then filled
    { sell: USDC, amountIn: 100n * U, filledIn: 100n * U, status: "Filled", life: { placed: 0, ended: 10 * DAY, fills: [{ ts: 10 * DAY, amount: 100n * U }] } },
    // sell XLM for USDC, still open for 5 days
    { sell: XLM, amountIn: 1000n * U, filledIn: 0n, status: "Open", life: { placed: 5 * DAY, ended: null, fills: [] } },
    // sell 0.0001 iBTC: not on Blend, so it earns nothing while it waits
    { sell: BTC, amountIn: 1_000n, filledIn: 1_000n, status: "Filled", life: { placed: 0, ended: DAY, fills: [{ ts: DAY, amount: 1_000n }] } },
    // an old USDC order whose start time the network no longer keeps
    { sell: USDC, amountIn: 5n * U, filledIn: 0n, status: "Cancelled", life: undefined },
  ];
  const t = earnedTotals(rows, (c) => apr[c] ?? null, 10 * DAY);
  close(t.wait.get(USDC), 100 * 0.0001 * 10);
  close(t.wait.get(XLM), 1000 * 0.000001 * 5);
  assert.equal(t.wait.has(BTC), false);
  assert.equal(t.unknown, 1);
  assert.deepEqual(Object.keys(t).sort(), ["unknown", "wait"]); // interest only
});

test("formats: six decimals for an estimate, small daily amounts still show, waiting time in words", () => {
  assert.equal(waitFmt(0.4312), "0.431200");
  assert.equal(waitFmt(0.0000004), "< 0.000001");
  assert.equal(waitFmt(0), "0.000000");
  assert.equal(dayFmt(0.0164), "0.0164");
  assert.equal(dayFmt(0.0000274), "0.000027");
  assert.equal(waitSpan(30), "under a minute");
  assert.equal(waitSpan(40 * 60), "40 minutes");
  assert.equal(waitSpan(3600), "1 hour");
  assert.equal(waitSpan(5 * 3600), "5 hours");
  assert.equal(waitSpan(3.5 * DAY), "3.5 days");
  assert.equal(waitSpan(12 * DAY), "12 days");
});
