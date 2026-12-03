// Exchange prices for the price band (lib.js): the ticker answers of each source, the median, freshness and agreement.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CEX_SOURCES, cexPrice, cexSymbol, parseTicker, rateGapBps } from "../lib.js";

describe("exchange prices", () => {
  test("the exchange symbol of a coin: XLM, and Iora's testnet coins without the i", () => {
    assert.equal(cexSymbol("XLM"), "XLM");
    assert.equal(cexSymbol("iBTC"), "BTC");
    assert.equal(cexSymbol("iAVAX"), "AVAX");
    assert.equal(cexSymbol("USDC"), null);
    assert.equal(cexSymbol("ABCD"), null);
    assert.equal(cexSymbol(undefined), null);
  });

  test("the ticker URLs (Kraken calls Bitcoin XBT; OKX and Binance quote in USDT)", () => {
    assert.equal(CEX_SOURCES.coinbase("XLM"), "https://api.exchange.coinbase.com/products/XLM-USD/ticker");
    assert.equal(CEX_SOURCES.kraken("BTC"), "https://api.kraken.com/0/public/Ticker?pair=XBTUSD");
    assert.equal(CEX_SOURCES.bitstamp("XLM"), "https://www.bitstamp.net/api/v2/ticker/xlmusd/");
    assert.equal(CEX_SOURCES.okx("XLM"), "https://www.okx.com/api/v5/market/ticker?instId=XLM-USDT");
    assert.equal(CEX_SOURCES.binance("XLM"), "https://api.binance.com/api/v3/ticker/price?symbol=XLMUSDT");
  });

  test("each source's answer (as they answered on 3 Dec 2026)", () => {
    assert.equal(parseTicker("coinbase", { ask: "0.1168", bid: "0.1167", price: "0.116784" }), 0.116784);
    assert.equal(parseTicker("binance", { symbol: "XLMUSDT", price: "0.11700000" }), 0.117);
    assert.equal(parseTicker("kraken", { error: [], result: { XXLMZUSD: { a: ["0.1169"], c: ["0.116900", "100"] } } }), 0.1169);
    assert.equal(parseTicker("bitstamp", { last: "0.11695", high: "0.12" }), 0.11695);
    assert.equal(parseTicker("okx", { code: "0", data: [{ instId: "XLM-USDT", last: "0.1170" }] }), 0.117);
    // errors and junk: no price
    assert.equal(parseTicker("kraken", { error: ["EQuery:Unknown asset pair"], result: {} }), null);
    assert.equal(parseTicker("binance", { code: 0, msg: "Service unavailable from a restricted location" }), null);
    assert.equal(parseTicker("coinbase", { price: "0" }), null);
    assert.equal(parseTicker("okx", { data: [] }), null);
    assert.equal(parseTicker("nobody", { price: "1" }), null);
    assert.equal(parseTicker("coinbase", null), null);
  });

  test("the median of the fresh sources; too few, too old or disagreeing: none", () => {
    const now = 1_000_000;
    const q = (price, ageSec = 5) => ({ price, at: now - ageSec * 1000 });
    assert.deepEqual(cexPrice({ a: q(0.117), b: q(0.1168), c: q(0.1172) }, { now }), { usd: 0.117, n: 3, spreadBps: 34 });
    assert.equal(cexPrice({ a: q(0.117), b: q(0.118) }, { now }).usd, 0.1175); // even count: the middle two
    assert.match(cexPrice({ a: q(0.117) }, { now }).why, /1 of 2 exchanges answered/);
    assert.match(cexPrice({ a: q(0.117), b: q(0.117, 120) }, { now }).why, /1 of 2/); // one is 2 min old
    assert.match(cexPrice({ a: q(0.117), b: q(0.125) }, { now }).why, /the exchanges disagree by 6\.6%/);
    assert.match(cexPrice(undefined, { now }).why, /0 of 2/);
    assert.equal(cexPrice({ a: q(0.117) }, { now, minSources: 1 }).usd, 0.117);
  });

  test("the gap between two rates, either way round", () => {
    assert.equal(rateGapBps(0.127, 0.1), 2700);
    assert.equal(rateGapBps(0.1, 0.127), 2700);
    assert.equal(rateGapBps(1, 1), 0);
    assert.equal(rateGapBps(0, 1), null);
  });
});
