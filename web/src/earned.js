// What an order earned while it waited for its price. Pure helpers (no DOM, no network): the order tables, the
// History lines, the Summary and the fill notices all use these, so one order always shows the same number everywhere.
//
// While an order waits, its coins stay in the vault. USDC and XLM sit on Blend and earn interest the whole time; a
// coin that is not on Blend (the Iora test coins) waits as it is and earns nothing. The vault keeps ONE Blend
// balance per coin for everything it holds, and Blend keeps no history of its rate, so the interest cannot be read
// back per order: it is ESTIMATED with today's rate, from when the order was placed until it filled or was cancelled.

const YEAR = 365 * 86400;
const coins = (units) => Number(units) / 1e7;

/**
 * Order id -> { placed, ended, fills } from the vault's events, oldest first. `events`: [{ name, id, ts, data }]
 * (`ts` in seconds, `data` as decoded from the event). `fills`: [{ ts, amount }], the amount SOLD in each fill
 * (units); `ended`: the time of the order's last fill or of its cancellation.
 */
export function orderLives(events) {
  const lives = new Map();
  for (const e of events) {
    if (!["order_placed", "order_filled", "order_cancelled"].includes(e.name) || !e.ts) continue;
    const id = Number(e.id);
    if (!Number.isInteger(id)) continue;
    const l = lives.get(id) || { placed: null, ended: null, fills: [] };
    if (e.name === "order_placed") l.placed = e.ts;
    else {
      l.ended = e.ts;
      if (e.name === "order_filled") l.fills.push({ ts: e.ts, amount: BigInt(e.data.amount_in) });
    }
    lives.set(id, l);
  }
  return lives;
}

/**
 * Interest an order's waiting coins earned, ESTIMATED at one yearly rate `apr` (today's): the amount still waiting
 * times the rate times the time, from when the order was placed until it filled or was cancelled (an open order:
 * until `now`). Each fill makes the amount still waiting smaller; a DCA order keeps one part waiting at a time.
 *   o: { amountIn, filledIn (units), open (still open?), part (units; a DCA order only) }
 *   life: from orderLives; null when the vault's events no longer show the order
 *   apr: today's yearly rate of the waiting coin; null when that coin earns nothing (or the rate is not known)
 * Returns null without a rate. Otherwise { est, perDay, secs }, in whole coins: `est` (and `secs`, how long it has
 * waited) is null when the start time is not known; `perDay` (open orders only) needs no start time.
 */
export function waitInterest(o, life, apr, now) {
  if (apr === null || apr === undefined || !Number.isFinite(apr)) return null;
  const left = BigInt(o.amountIn) - BigInt(o.filledIn);
  const perDay = o.open && left > 0n ? (coins(left) * apr) / 365 : 0;
  if (!life || life.placed === null || life.placed === undefined) return { est: null, perDay, secs: null };
  const end = Math.max(life.placed, o.open ? now : (life.ended ?? now));
  let est = 0;
  if (o.part) {
    est = (coins(o.part) * apr * (end - life.placed)) / YEAR;
  } else {
    let waiting = BigInt(o.amountIn);
    let t = life.placed;
    for (const f of life.fills || []) {
      if (f.ts > end) break;
      if (f.ts > t) {
        est += (coins(waiting) * apr * (f.ts - t)) / YEAR;
        t = f.ts;
      }
      waiting = waiting > f.amount ? waiting - f.amount : 0n;
    }
    est += (coins(waiting) * apr * (end - t)) / YEAR;
  }
  return { est, perDay, secs: end - life.placed };
}

/**
 * Interest totals over a vault's orders (every market, both directions). `rows`: [{ sell, amountIn, filledIn, part,
 * status, life }]; `aprOf(coin)`: today's yearly rate of a coin that earns while it waits, or null. Returns
 *   wait: Map coin -> estimated interest earned while waiting (whole coins; coins that earned nothing are left out)
 *   unknown: orders whose coin earns but whose waiting interest cannot be estimated (start time not known)
 */
export function earnedTotals(rows, aprOf, now) {
  const wait = new Map();
  let unknown = 0;
  for (const r of rows) {
    const w = waitInterest({ ...r, open: r.status === "Open" }, r.life, aprOf(r.sell), now);
    if (w && w.est === null) unknown++;
    else if (w && w.est > 0) wait.set(r.sell, (wait.get(r.sell) || 0) + w.est);
  }
  return { wait, unknown };
}

/** An interest estimate: six decimals, so that small amounts still show. */
export const waitFmt = (v) =>
  v > 0 && v < 0.000001 ? "< 0.000001" : v.toLocaleString("en-US", { minimumFractionDigits: 6, maximumFractionDigits: 6 });

/** Interest per day: four decimals, or two significant digits below 0.0001 (XLM earns very little). */
export const dayFmt = (v) =>
  v > 0 && v < 0.0001 ? v.toLocaleString("en-US", { maximumSignificantDigits: 2 }) : v.toLocaleString("en-US", { maximumFractionDigits: 4 });

/** How long an order waited, in words: "under a minute", "40 minutes", "5 hours", "3.5 days", "12 days". */
export function waitSpan(secs) {
  if (!(secs >= 60)) return "under a minute";
  const f = (n, w) => {
    const r = n < 10 ? Math.round(n * 10) / 10 : Math.round(n);
    return `${r} ${w}${r === 1 ? "" : "s"}`;
  };
  if (secs < 3600) return f(secs / 60, "minute");
  if (secs < 2 * 86400) return f(secs / 3600, "hour");
  return f(secs / 86400, "day");
}
