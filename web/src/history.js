// Pure helpers for the chart's market history (no DOM, no network): the price of a coin before Iora's pool for it
// existed, from api/history.js (Kraken, or the Reflector oracle). The pool's own trades always win after its first one.
import { ioraUnderlying } from "./prices.js";

/** Coins with a market history (api/history.js accepts the same ones). */
export const HISTORY_COINS = ["XLM", "BTC", "ETH", "SOL", "AVAX", "XRP"];

/** The coin whose market history a symbol uses ("iBTC" -> "BTC", "XLM" -> "XLM"), or null. */
export function historyCoin(sym) {
  const s = (ioraUnderlying(sym) || String(sym || "")).toUpperCase();
  return HISTORY_COINS.includes(s) ? s : null;
}

/**
 * Candles [[t, tf, o, h, l, c]] -> chart price points [{ t, p, m: 1, c? }] (m: market history, not a pool trade;
 * c: the candle's close).
 * Each candle becomes open, then low and high in the order that leads to the close, then the close; the chart's own
 * buckets rebuild the same candle from them. A flat candle (one price) is a single point. Nothing after `now`.
 */
export function candlesToPoints(candles, now = Infinity) {
  const out = [];
  for (const row of candles || []) {
    const [t, tf, o, h, l, c] = row.map(Number);
    if (!(t > 0 && tf > 0 && o > 0 && h > 0 && l > 0 && c > 0)) continue;
    const seq = o === h && h === l && l === c ? [o] : c >= o ? [o, l, h, c] : [o, h, l, c];
    seq.forEach((p, i) => {
      const at = Math.floor(t + (i * tf) / seq.length);
      // c: the candle's close, the only point the line view draws (the others are for the candle view)
      if (at <= now) out.push(i === seq.length - 1 ? { t: at, p, m: 1, c: 1 } : { t: at, p, m: 1 });
    });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** The market history before the pool's first point, then the pool's points (unchanged). */
export function joinHistory(market, pool) {
  if (!market || !market.length) return pool;
  const start = pool.length ? pool[0].t : Infinity;
  const before = market.filter((x) => x.t < start);
  return before.length ? [...before, ...pool] : pool;
}

/** Where the line is from, for the chart's caption. `start`: the pool's first point (seconds) or null. */
export function historyCaption(source, start, pool, fmtDate) {
  const src = source === "Reflector" ? "the Reflector oracle" : `${source || "market data"}`;
  if (!start) return `Market price from ${src} (USD), dashed; the pool has no trades yet.`;
  return `Before ${fmtDate(start)}: market price from ${src} (USD), dashed; after: trades in ${pool}.`;
}

/**
 * The market history per coin, fetched from api/history.js at most once at a time. A good answer is kept for
 * `ttlMs` (the API's own cache is 5 minutes); a failed one (HTTP error such as 503, no answer, a bad body) only for
 * `retryMs`, so the chart asks again soon instead of staying empty for the rest of the visit. Callers that ask while
 * a request is on its way share it.
 *   load(coin) -> Promise<{ source, pts } | null>
 */
export function historyLoader({ fetchJson, now = () => Date.now(), ttlMs = 5 * 60_000, retryMs = 20_000 }) {
  const cache = new Map(); // coin -> { at, ok, value } | { pending: Promise }
  return function load(coin) {
    const c = cache.get(coin);
    if (c && c.pending) return c.pending;
    if (c && now() - c.at < (c.ok ? ttlMs : retryMs)) return Promise.resolve(c.value);
    const pending = Promise.resolve()
      .then(() => fetchJson(`/api/history?coin=${encodeURIComponent(coin)}`))
      .then((j) => (j && j.ok && Array.isArray(j.candles) ? { source: j.source, pts: candlesToPoints(j.candles, Math.floor(now() / 1000)) } : null))
      .catch(() => null)
      .then((value) => {
        cache.set(coin, { at: now(), ok: !!(value && value.pts.length), value });
        return value;
      });
    cache.set(coin, { pending });
    return pending;
  };
}

/**
 * The chart's pool points after a history scan: the stored points from before the scan's first trade, the scan's
 * trades (`got`), and the points added live in this session (in `session` but not stored). Sorted by time (stable),
 * with a point equal to the one before it dropped. One pass over each list: the stored points are looked up by
 * time and price in a set, not searched for each live point.
 */
export function mergeTradePoints(stored, got, session) {
  const first = got.length ? got[0].t : Infinity;
  const seen = new Set(stored.map((c) => `${c.t}:${c.p}`));
  const live = session.filter((x) => !seen.has(`${x.t}:${x.p}`));
  const merged = [...stored.filter((x) => x.t < first), ...got, ...live].sort((a, b) => a.t - b.t);
  return merged.filter((x, i) => i === 0 || x.p !== merged[i - 1].p || x.t !== merged[i - 1].t);
}
