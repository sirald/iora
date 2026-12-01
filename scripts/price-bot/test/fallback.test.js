import { test } from "node:test";
import assert from "node:assert/strict";
import { combine, fetchQuotes, symbolOf } from "../fallback.js";

test("pool names map to real-world symbols", () => {
  assert.equal(symbolOf("iBTC"), "BTC");
  assert.equal(symbolOf("iAVAX"), "AVAX");
  assert.equal(symbolOf("XLM"), "XLM");
  assert.equal(symbolOf("USDC"), "USDC");
  assert.equal(symbolOf("weird"), null);
  assert.equal(symbolOf(undefined), null);
});

test("two agreeing sources give their median", () => {
  const r = combine([{ source: "coinbase", price: 100 }, { source: "coingecko", price: 100.5 }]);
  assert.equal(r.price, 100.25);
  assert.deepEqual(r.sources, ["coinbase", "coingecko"]);
});

test("one source is not enough by default", () => {
  const r = combine([{ source: "coinbase", price: 100 }]);
  assert.equal(r.price, null);
  assert.match(r.why, /1 of 2/);
});

test("sources that disagree by more than the limit give no price", () => {
  const r = combine([{ source: "coinbase", price: 100 }, { source: "coingecko", price: 103 }], { maxSpread: 0.01 });
  assert.equal(r.price, null);
  assert.match(r.why, /disagree/);
});

test("bad quotes are ignored", () => {
  const r = combine([{ source: "a", price: NaN }, { source: "b", price: 0 }, { source: "c", price: -1 }, null, { source: "d", price: 5 }]);
  assert.equal(r.price, null);
  assert.equal(combine(undefined).price, null);
});

const fakeFetch = (table) => async (url) => {
  for (const [part, body] of table) {
    if (url.includes(part)) {
      if (body instanceof Error) throw body;
      return { ok: true, json: async () => body };
    }
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

test("fetchQuotes collects both sources per symbol and survives a failing one", async () => {
  const fetchFn = fakeFetch([
    ["coingecko", { bitcoin: { usd: 90000 }, "usd-coin": { usd: 0.9999 } }],
    ["BTC-USD", { data: { amount: "90100.5" } }],
    ["USDC-USD", new Error("timeout")],
  ]);
  const { quotes, errors } = await fetchQuotes(["BTC", "USDC"], { fetchFn });
  assert.deepEqual(quotes.BTC.map((q) => q.source).sort(), ["coinbase", "coingecko"]);
  assert.equal(combine(quotes.BTC).price, (90000 + 90100.5) / 2);
  assert.equal(quotes.USDC.length, 1);
  assert.equal(combine(quotes.USDC).price, null); // only one source: no backup price
  assert.equal(errors.length, 1);
});
