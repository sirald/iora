// Pure logic of the Iora keeper: no network calls, no Stellar SDK. keeper.js wires these into the RPC and the
// transaction flow; test/*.test.js tests them with `npm test`.
import fs from "node:fs";

// ---------------------------------------------------------------------------
// Single-instance lock (works on Linux and Windows, no flock needed)
// ---------------------------------------------------------------------------

/** True if a process with this PID exists (EPERM: it exists but belongs to another user). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

/**
 * Takes the lock file, writing this process's PID into it. If the file names a process that is no longer running
 * (or this very PID, e.g. a container where the keeper is always PID 1), the stale lock is taken over.
 * A file with no readable PID that is younger than `freshMs` is treated as held: another keeper may be between
 * creating the file and writing its PID.
 * Returns { ok: true, release } or { ok: false, pid } (pid: the running holder, or null if unknown).
 */
export function acquireLock(file, { pid = process.pid, isAlive = pidAlive, freshMs = 10_000, now = Date.now } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, "wx");
      try {
        fs.writeSync(fd, String(pid));
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, release: () => releaseLock(file, pid) };
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
    }
    let text = "";
    let mtime = 0;
    try {
      text = fs.readFileSync(file, "utf8").trim();
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      continue; // removed in the meantime: try again
    }
    const holder = /^\d+$/.test(text) ? Number(text) : NaN;
    if (Number.isInteger(holder) && holder !== pid && isAlive(holder)) return { ok: false, pid: holder };
    if (!Number.isInteger(holder) && now() - mtime < freshMs) return { ok: false, pid: null };
    try {
      fs.unlinkSync(file); // stale: its process is gone
    } catch {}
  }
  return { ok: false, pid: null };
}

/** Removes the lock file, but only if it is still ours. */
export function releaseLock(file, pid = process.pid) {
  try {
    if (fs.readFileSync(file, "utf8").trim() === String(pid)) fs.unlinkSync(file);
  } catch {}
}

// ---------------------------------------------------------------------------
// On-chain failures per order: after `threshold` failures the order rests for `pauseMs`
// ---------------------------------------------------------------------------

export class FailureGuard {
  constructor({ threshold = 3, pauseMs = 6 * 3600_000 } = {}) {
    this.threshold = Math.max(1, threshold);
    this.pauseMs = pauseMs;
    this.map = new Map(); // key -> { n, last, until }
  }

  /** Records an on-chain failure. Returns { n, paused, until }: paused is true when this failure starts a pause. */
  record(key, now = Date.now()) {
    const e = this.map.get(key) || { n: 0, last: 0, until: 0 };
    // Failures long apart do not add up: a fresh run starts after a quiet pause-length period.
    if (e.last && now - e.last > this.pauseMs) e.n = 0;
    e.n++;
    e.last = now;
    let paused = false;
    if (e.n >= this.threshold) {
      e.until = now + this.pauseMs;
      e.n = 0;
      paused = true;
    }
    this.map.set(key, e);
    return { n: paused ? this.threshold : e.n, paused, until: e.until };
  }

  /** The time until which the key rests, or 0. */
  pausedUntil(key, now = Date.now()) {
    const e = this.map.get(key);
    return e && e.until > now ? e.until : 0;
  }

  /** How many keys are resting now. */
  pausedCount(now = Date.now()) {
    let n = 0;
    for (const e of this.map.values()) if (e.until > now) n++;
    return n;
  }

  clear(key) {
    this.map.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Fee budget: per hour (sliding window) and per scan round
// ---------------------------------------------------------------------------

export class FeeBudget {
  /** Limits in stroops; 0 or less = no limit. */
  constructor({ perHour = 0, perRound = 0 } = {}) {
    this.perHour = perHour;
    this.perRound = perRound;
    this.entries = []; // { id, at, fee } (fee: reserved maximum until settled, then what was charged)
    this.round = 0;
    this.seq = 0;
  }

  _prune(now) {
    while (this.entries.length && now - this.entries[0].at > 3600_000) this.entries.shift();
  }

  spentLastHour(now = Date.now()) {
    this._prune(now);
    return this.entries.reduce((a, e) => a + e.fee, 0);
  }

  startRound() {
    this.round = 0;
  }

  /**
   * Why a write of `fee` stroops may not go out now, or null if it may. round=false: TTL upkeep, which runs in the
   * background between scans and has its own per-transaction cap, so only the hourly budget applies to it.
   */
  blockReason(fee = 0, now = Date.now(), { round = true } = {}) {
    if (this.perHour > 0 && this.spentLastHour(now) + fee > this.perHour) return "hourly fee budget";
    if (round && this.perRound > 0 && this.round + fee > this.perRound) return "per-round fee budget";
    return null;
  }

  /** Reserves the maximum fee of a transaction about to be sent; returns an id for settle(). round=false: not counted in the round. */
  reserve(fee, now = Date.now(), { round = true } = {}) {
    const id = ++this.seq;
    this.entries.push({ id, at: now, fee, round });
    if (round) this.round += fee;
    return id;
  }

  /** Replaces a reservation with what was really charged (0 when the network did not take the transaction). */
  settle(id, charged) {
    const e = this.entries.find((x) => x.id === id);
    if (!e) return;
    if (e.round !== false) {
      this.round += charged - e.fee;
      if (this.round < 0) this.round = 0;
    }
    e.fee = charged;
  }
}

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

/** XLM (string or number) to stroops; NaN-safe (returns the fallback). */
export function xlmToStroops(x, fallback = 0) {
  const n = Number(x);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e7) : fallback;
}

/**
 * The inclusion fee to bid, in stroops: the chosen percentile of recent Soroban inclusion fees (getFeeStats),
 * never below `base` and never above `max` (0 = no maximum). Falls back to `base` when the stats are missing.
 */
export function inclusionFeeFrom(stats, { base = 100, percentile = "p70", max = 0 } = {}) {
  const src = stats && (stats.sorobanInclusionFee || stats.inclusionFee);
  const v = src ? Number(src[percentile] ?? src.p50 ?? src.mode) : NaN;
  let fee = Number.isFinite(v) && v > base ? Math.ceil(v) : base;
  if (max > 0 && fee > max) fee = Math.max(base, max);
  return fee;
}

/** True when a transaction's total fee (inclusion + resource, stroops) is within the cap (0 = no cap). */
export const withinFeeCap = (totalFee, cap) => !(cap > 0) || Number(totalFee) <= cap;

/**
 * A fee setting in XLM: the number written, if it is 0 or more; otherwise the default. A typo such as "2 XLM" must not
 * switch a cap off (it used to become 0, "no cap"); 0 still switches it off, but only when it is written as 0.
 * Returns { value, bad } (bad: the text was not a number, the default is used).
 */
export function xlmSetting(raw, def) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { value: def, bad: false };
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && n >= 0 ? { value: n, bad: false } : { value: def, bad: true };
}

// ---------------------------------------------------------------------------
// Authorization: the keeper signs for nothing but its own transaction
// ---------------------------------------------------------------------------

/**
 * No keeper write needs the keeper's authorization: execute, fill_via, cross, fill_many and a factory's extend_ttl
 * call no require_auth on its address. Authorization entries in a simulation therefore mean that a contract in the
 * call (or the RPC server itself) asks for the keeper's signature for something else, such as a token transfer out of
 * the keeper's account. Entries with source-account credentials need no separate signature (the transaction's
 * signature covers them), so signing such a transaction would authorize that transfer. It is never sent.
 * `auth`: the simulation's `result.auth`. Returns null when there is nothing to authorize, else the reason.
 */
export function authAsked(auth) {
  const n = Array.isArray(auth) ? auth.length : 0;
  return n > 0 ? `the simulation asks the keeper to authorize ${n} call${n === 1 ? "" : "s"} in its name` : null;
}

/** How many contract-call operations of a transaction (`tx.operations`) carry authorization entries; 0 to be signed. */
export function opsWithAuth(ops) {
  return (Array.isArray(ops) ? ops : []).filter((o) => o && o.type === "invokeHostFunction" && Array.isArray(o.auth) && o.auth.length > 0).length;
}

/** True when a sendTransaction error result names a bad sequence number. */
export const isBadSeq = (name) => /bad_?seq/i.test(String(name || ""));

/**
 * A transaction's hash as the network knows it: 64 hex characters (what getTransaction looks up). In SDK 17
 * tx.hash() is a Uint8Array, whose toString("hex") ignores "hex" and gives "241,103,95,...": no RPC finds that.
 */
export function txHash(tx) {
  return Buffer.from(tx.hash()).toString("hex");
}

/** The sequence to build on: the RPC's, unless we know a later one this account has already used on chain. */
export function pickSequence(rpcSeq, knownSeq) {
  const a = BigInt(rpcSeq);
  if (knownSeq === undefined || knownSeq === null) return a;
  const b = BigInt(knownSeq);
  return b > a ? b : a;
}

// ---------------------------------------------------------------------------
// RPC: list, error classification and server choice
// ---------------------------------------------------------------------------

/** RPC_URL first, then every entry of the comma-separated RPC_FALLBACK, then the extra defaults; no duplicates. */
export function rpcList(primary, fallback, extra = []) {
  const list = [primary, ...String(fallback || "").split(","), ...extra].map((s) => String(s || "").trim()).filter(Boolean);
  return [...new Set(list)];
}

/** Short reason for an RPC failure: "timeout", "HTTP 503", or the network error. */
export function rpcFailReason(e) {
  const status = e && e.response && e.response.status;
  if (status) return `HTTP ${status}`;
  const msg = String((e && e.message) || e || "");
  if (/did not answer|timeout|timed out|TimeoutError|aborted|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(msg)) return `timeout (${msg.slice(0, 80)})`;
  return msg.slice(0, 120) || "unknown error";
}

/** True for failures worth repeating on another server (network, timeout, 429, 5xx, RPC overload). */
export function transientRpc(e) {
  const status = e && e.response && e.response.status;
  if (status === 429 || (status >= 500 && status < 600)) return true;
  return /fetch failed|network|timeout|timed out|aborted|ECONN|socket|EAI_AGAIN|ENOTFOUND|did not answer|queue full|retry later/i.test(
    String((e && e.message) || e),
  );
}

/**
 * Which RPC server to use. The first server is preferred; after it fails, the others are used and the first one is
 * tried again after a back-off that doubles with each failure that comes soon after the last one (1, 2, 4 ... up to
 * maxMs), so a flaky first server does not make the keeper switch back and forth every few minutes.
 */
export class RpcPicker {
  constructor(n, { baseMs = 60_000, maxMs = 30 * 60_000 } = {}) {
    this.n = n;
    this.baseMs = baseMs;
    this.maxMs = maxMs;
    this.cur = 0;
    this.strikes = 0; // failures of the first server close together
    this.primaryFailedAt = null;
    this.retryAt = 0; // when the first server is tried again
    this.consecutiveErrors = 0; // failed attempts in a row, any server
    this.lastError = null;
  }

  /** Server indexes to try, in order. */
  order(now = Date.now()) {
    const start = this.cur !== 0 && now >= this.retryAt ? 0 : this.cur;
    return Array.from({ length: this.n }, (_, i) => (start + i) % this.n);
  }

  /** Returns "primary" when this success moved the keeper back to the first server, "switched" when to another one. */
  success(idx) {
    this.consecutiveErrors = 0;
    if (idx === this.cur) return null;
    this.cur = idx;
    return idx === 0 ? "primary" : "switched";
  }

  failure(idx, reason, now = Date.now()) {
    this.consecutiveErrors++;
    this.lastError = `${idx}: ${reason}`;
    if (idx !== 0) return;
    // A failure long after the previous one starts the back-off again from the bottom.
    this.strikes = this.primaryFailedAt !== null && now - this.primaryFailedAt < this.maxMs + this.baseMs ? this.strikes + 1 : 1;
    this.primaryFailedAt = now;
    this.retryAt = now + Math.min(this.baseMs * 2 ** (this.strikes - 1), this.maxMs);
  }
}

// ---------------------------------------------------------------------------
// Memory: forget everything kept about an order once it is closed
// ---------------------------------------------------------------------------

/**
 * Removes an order's entries from the per-order maps: plain "vault:id" keys, "venue:vault:id" notes and cross-pair
 * keys "x:a|b" that name it. `maps` are Maps or Sets keyed by strings.
 */
export function forgetOrder(key, maps) {
  for (const m of maps) {
    if (!m) continue;
    m.delete(key);
    m.delete(`venue:${key}`);
    for (const k of m.keys()) {
      if (typeof k === "string" && k.startsWith("x:") && (k.startsWith(`x:${key}|`) || k.endsWith(`|${key}`))) m.delete(k);
    }
  }
}

// ---------------------------------------------------------------------------
// RPC rate limiting: token bucket per server, AIMD on HTTP 429, Retry-After
// ---------------------------------------------------------------------------

/** RPC_MAX_RPS: one number for every server, or a comma list in server order (the last value repeats). */
export function rpsList(spec, n, fallback) {
  const vals = String(spec ?? "")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((x) => Number.isFinite(x) && x > 0);
  if (!vals.length) return Array.from({ length: n }, () => fallback);
  return Array.from({ length: n }, (_, i) => vals[Math.min(i, vals.length - 1)]);
}

/**
 * A token bucket that also works as a FIFO queue: take() always takes a token and says how long the caller must
 * wait before using it (0 = now). Tokens may go negative; each later caller waits its turn behind the earlier ones.
 * The rate can change at any time (AIMD below).
 */
export class TokenBucket {
  constructor(rate, burst = Math.max(1, rate), now = Date.now()) {
    this.rate = rate; // tokens per second
    this.burst = burst;
    this.tokens = burst;
    this.at = now;
  }

  _refill(now) {
    if (now > this.at) {
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate);
      this.at = now;
    }
  }

  /** Takes one token; returns the wait in ms before the request may go out. */
  take(now = Date.now()) {
    this._refill(now);
    this.tokens -= 1;
    if (this.tokens >= 0 && this.at <= now) return 0;
    // the moment the bucket is back at zero: from `at` (which is in the future after drain()), at `rate`
    return Math.max(0, Math.ceil(this.at + (Math.max(0, -this.tokens) / this.rate) * 1000 - now));
  }

  /** The wait in ms a take() now would have to do, without taking anything. */
  peek(now = Date.now()) {
    const t = this.at <= now ? Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate) : this.tokens;
    const after = t - 1;
    if (after >= 0 && this.at <= now) return 0;
    return Math.max(0, Math.ceil(Math.max(this.at, now) + (Math.max(0, -after) / this.rate) * 1000 - now));
  }

  /** Takes a token only if one is free right now (no waiting, no debt): background work never queues ahead. */
  tryTake(now = Date.now()) {
    this._refill(now);
    if (this.tokens >= 1 && this.at <= now) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  /** Nothing goes out before `until`, and no tokens build up meanwhile (after a 429: no burst when it ends). */
  drain(until) {
    this.tokens = Math.min(this.tokens, 0);
    this.at = Math.max(this.at, until);
  }

  setRate(rate, now = Date.now()) {
    this._refill(now);
    this.rate = rate;
  }
}

/**
 * Additive increase, multiplicative decrease: a 429 halves the rate (not below `min`); after `holdMs` without a 429
 * the rate grows back by `stepPerSec` every second, up to `max`.
 */
export class Aimd {
  constructor(max, { min = Math.min(0.5, max), stepPerSec = max / 60, holdMs = 30_000 } = {}) {
    this.max = max;
    this.min = min;
    this.stepPerSec = stepPerSec;
    this.holdMs = holdMs;
    this.cur = max;
    this.cutAt = -Infinity;
    this.at = 0;
  }

  /** The rate allowed now. */
  rate(now = Date.now()) {
    if (this.cur < this.max) {
      const from = Math.max(this.at, this.cutAt + this.holdMs);
      if (now > from) {
        this.cur = Math.min(this.max, this.cur + ((now - from) / 1000) * this.stepPerSec);
        this.at = now;
      }
    }
    return this.cur;
  }

  /** A 429 came back: halve the rate (several 429s within one second count once). */
  cut(now = Date.now()) {
    this.rate(now);
    if (now - this.cutAt < 1000) return this.cur;
    this.cur = Math.max(this.min, this.cur / 2);
    this.cutAt = now;
    this.at = now;
    return this.cur;
  }
}

/** The Retry-After of an HTTP error in ms (seconds or an HTTP date), capped at maxMs; null when absent/unreadable. */
export function retryAfterMs(e, now = Date.now(), maxMs = 60_000) {
  const h = e && e.response && e.response.headers;
  if (!h) return null;
  const raw = typeof h.get === "function" ? h.get("retry-after") : (h["retry-after"] ?? h["Retry-After"]);
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const s = String(raw).trim();
  let ms;
  if (/^\d+(\.\d+)?$/.test(s)) ms = Number(s) * 1000;
  else {
    const t = Date.parse(s);
    if (!Number.isFinite(t)) return null;
    ms = t - now;
  }
  return Math.max(0, Math.min(maxMs, Math.round(ms)));
}

export const isRateLimited = (e) => !!(e && e.response && e.response.status === 429);

// ---------------------------------------------------------------------------
// RPC usage counter: requests per server and per method over the last full minute
// ---------------------------------------------------------------------------

export class RpcUsage {
  constructor(now = Date.now()) {
    this.start = now;
    this.cur = { servers: new Map(), methods: new Map(), rateLimited: 0, waitedMs: 0 };
    this.last = null; // the last complete minute
  }

  _roll(now) {
    if (now - this.start < 60_000) return;
    // A gap of several idle minutes: the last complete minute is the empty one just before now.
    this.last = now - this.start < 120_000 ? this.cur : { servers: new Map(), methods: new Map(), rateLimited: 0, waitedMs: 0 };
    this.cur = { servers: new Map(), methods: new Map(), rateLimited: 0, waitedMs: 0 };
    this.start = now - ((now - this.start) % 60_000);
  }

  count(server, method, now = Date.now()) {
    this._roll(now);
    this.cur.servers.set(server, (this.cur.servers.get(server) || 0) + 1);
    this.cur.methods.set(method, (this.cur.methods.get(method) || 0) + 1);
  }

  rateLimited(now = Date.now()) {
    this._roll(now);
    this.cur.rateLimited++;
  }

  waited(ms, now = Date.now()) {
    this._roll(now);
    this.cur.waitedMs += ms;
  }

  /** The last complete minute: { per_server: {url: n}, top_methods: [[method, n] x5], total, rate_limited, waited_ms }. */
  lastMinute(now = Date.now()) {
    this._roll(now);
    const m = this.last;
    if (!m) return null;
    const total = [...m.servers.values()].reduce((a, b) => a + b, 0);
    return {
      total,
      per_server: Object.fromEntries(m.servers),
      top_methods: [...m.methods].sort((a, b) => b[1] - a[1]).slice(0, 5),
      rate_limited: m.rateLimited,
      waited_ms: m.waitedMs,
    };
  }
}

// ---------------------------------------------------------------------------
// Adaptive scan interval
// ---------------------------------------------------------------------------

/**
 * How close an order is to filling: output it would get now / output its limit needs (1 = exactly at the limit).
 * Null when either is unknown.
 */
export function limitRatio(q, need) {
  if (q === null || q === undefined || need === null || need === undefined) return null;
  const n = Number(need);
  if (!(n > 0)) return null;
  return Number(q) / n;
}

/** True when the order is within `nearPct` percent of its limit (or past it). An unknown ratio counts as near. */
export const isNear = (ratio, nearPct) => ratio === null || ratio >= 1 - nearPct / 100;

/**
 * The time to wait between full scans: every ledger (0) while any order is near its limit (or could cross, or is
 * due, or events cannot be read), `idleMs` otherwise.
 */
export function scanIntervalMs({ near, eventsOk, idleMs }) {
  return near || !eventsOk ? 0 : idleMs;
}

// ---------------------------------------------------------------------------
// Crossing: bounded work per scan (IORA-06)
// ---------------------------------------------------------------------------

/**
 * Picks the crossing candidates for this scan: vaults in turn starting at `cursor`, at most `perVault` orders of
 * each and at most `max` in all. `groups` is [[vault, orders[]], ...] (each vault's orders already in its own turn).
 * Returns { list, nextCursor }; the cursor moves on by the vaults used, so a large book is covered over several scans.
 */
export function takeCandidates(groups, cursor = 0, { max = 200, perVault = 12 } = {}) {
  const n = groups.length;
  const list = [];
  let used = 0;
  for (let i = 0; i < n && list.length < max; i++) {
    const orders = groups[(cursor + i) % n][1];
    list.push(...orders.slice(0, Math.min(perVault, max - list.length)));
    used = i + 1;
  }
  return { list, nextCursor: n ? (cursor + used) % n : 0 };
}

/**
 * The crossing pairs to try, lazily: for each order a (starting at `offset` and wrapping), the opposite orders b in
 * other vaults whose limits overlap, most generous first, at most `perOrder` per a; each pair once. Opposite orders
 * are found through an index by direction, so the work is about list size x perOrder, not list size squared.
 * `limitOf(x)` gives the order's limit (BigInt); two limits overlap when la * lb >= scale * scale.
 * `isUsed(key)` is asked as pairs are produced (an order crossed earlier in the same pass is skipped).
 * Yields { a, b, index } (index: a's position in `list`).
 */
export function* crossPairs(list, { offset = 0, perOrder = 2, scale = 10_000_000n, isUsed = () => false } = {}) {
  const n = list.length;
  if (n < 2) return;
  const byDir = new Map();
  for (const o of list) {
    const k = `${o.tin}|${o.tout}`;
    if (!byDir.has(k)) byDir.set(k, []);
    byDir.get(k).push(o);
  }
  for (const g of byDir.values()) g.sort((p, q) => (q.limit > p.limit ? 1 : q.limit < p.limit ? -1 : 0));
  const seen = new Set();
  const need = scale * scale;
  for (let i = 0; i < n; i++) {
    const index = (((offset % n) + n) % n + i) % n;
    const a = list[index];
    if (isUsed(a.key)) continue;
    const opp = byDir.get(`${a.tout}|${a.tin}`);
    if (!opp) continue;
    let given = 0;
    for (const b of opp) {
      if (given >= perOrder) break;
      if (a.limit * b.limit < need) break; // sorted most generous first: no later b overlaps either
      if (b.vault === a.vault || isUsed(b.key)) continue;
      const pk = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`;
      if (seen.has(pk)) continue;
      seen.add(pk);
      given++;
      yield { a, b, index };
      if (isUsed(a.key)) break; // a was just crossed
    }
  }
}

/** A work budget for one pass: pairs tried, price quotes and time. */
export class WorkBudget {
  constructor({ pairs = 10, quotes = 24, ms = 4000 } = {}, now = Date.now()) {
    this.max = { pairs, quotes, ms };
    this.start = now;
    this.pairs = 0;
    this.quotes = 0;
  }

  /** May one more pair (needing up to `quotes` price quotes) start now? */
  canStart(quotes = 0, now = Date.now()) {
    return this.pairs < this.max.pairs && this.quotes + quotes <= this.max.quotes && now - this.start < this.max.ms;
  }

  pair() {
    this.pairs++;
  }

  quote(n = 1) {
    this.quotes += n;
  }
}

// ---------------------------------------------------------------------------
// Minimum output per route leg (slippage protection for filler routes)
// ---------------------------------------------------------------------------

/** A leg's minimum: its quote less `bps` basis points, rounded down; 0 without a positive quote. */
export function legMinOut(quote, bps) {
  if (quote === null || quote === undefined) return 0n;
  const q = BigInt(quote);
  if (q <= 0n) return 0n;
  const t = BigInt(Math.max(0, Math.min(10_000, Math.round(Number(bps) || 0))));
  return (q * (10_000n - t)) / 10_000n;
}

/**
 * Minimums for the legs of a route whose legs all pay out the bought token (one leg, or a split over pools):
 * each leg's own quote less the tolerance, raised where needed so that together they still cover `need` (what the
 * vault's limit requires; 0 = no floor), shared in proportion to the quotes. A leg's minimum never exceeds its quote.
 * Returns null when the quotes together cannot cover `need` (the route cannot meet the limit).
 */
export function splitMins(quotes, need, bps) {
  const qs = quotes.map((q) => (q === null || q === undefined ? 0n : BigInt(q)));
  const total = qs.reduce((a, b) => a + b, 0n);
  const n = BigInt(need || 0);
  if (n > total) return null;
  return qs.map((q) => {
    const tol = legMinOut(q, bps);
    const share = total > 0n && n > 0n ? (n * q + total - 1n) / total : 0n; // ceil(need * q / total)
    const m = tol > share ? tol : share;
    return m > q ? q : m;
  });
}

/**
 * A route through an intermediate token: leg 1 sells the order's amount for the mid token (quote q1), leg 2 sells
 * the mid token. Leg 2 is planned for leg 1's MINIMUM, so any leg-1 result the tolerance allows can pay for it;
 * what leg 1 brings above that minimum is sent to the vault by the filler's `sweep` step. Returns { min1, in2 }.
 */
export function viaPlan(q1, bps) {
  const min1 = legMinOut(q1, bps);
  return { min1, in2: min1 };
}

/**
 * Comet's max_price: the highest spot price (token in per token out, 7 decimals) the pool may reach. A loose
 * ceiling, `factor` times the worst average price the leg's minimum allows (amount in / minimum out); the minimum
 * itself is the real protection. factor <= 0 or no minimum: no ceiling (i128 max).
 */
export function cometMaxPrice(amountIn, minOut, factor, scale = 10_000_000n) {
  const I128_MAX = 170141183460469231731687303715884105727n;
  const m = BigInt(minOut || 0);
  const f = Number(factor);
  if (!(f > 0) || m <= 0n) return I128_MAX;
  const avg = (BigInt(amountIn) * scale + m - 1n) / m;
  const p = (avg * BigInt(Math.round(f * 100))) / 100n;
  return p > I128_MAX ? I128_MAX : p;
}

/**
 * Whether a filler route that failed in simulation should simply be tried again on the next ledger (a quote that
 * moved past the tolerance: free, no penalty) instead of falling back to the vault's own route. After `max`
 * misses in a row the fallback is used, so a venue that is broken for good cannot hold an order up.
 */
export const retryRoute = (misses, max) => misses < max;

// ---------------------------------------------------------------------------
// Fill latency: timed stages per fill, and p50 / p90 over the last fills
// ---------------------------------------------------------------------------

/** The stages of one fill, in order. "ledger" is the moment the keeper saw the ledger that made the fill possible. */
export const FILL_STAGES = ["event", "order", "quote", "sim", "sent", "included"];

/**
 * Times one fill from `t0` (when the keeper saw ledger `ledger` close: the ledger with the new order, or the one in
 * which the price met the limit). Each stage keeps its first mark, in ms after t0.
 */
export class FillTimer {
  constructor(t0, ledger) {
    this.t0 = t0;
    this.ledger = ledger;
    this.marks = {};
    this.includedLedger = null;
  }

  mark(stage, at = Date.now()) {
    if (this.marks[stage] === undefined) this.marks[stage] = Math.max(0, Math.round(at - this.t0));
  }

  /** Ledgers between the trigger ledger and the one the fill was written in (1 = the next ledger, the target). */
  ledgersLater() {
    return this.includedLedger !== null && this.ledger ? this.includedLedger - this.ledger : null;
  }

  /** "fill timing: event+Xms order+..ms quote+Yms sim+Zms sent+Wms included L(N+k)" (stages that did not happen are left out). */
  line() {
    const parts = FILL_STAGES.filter((s) => this.marks[s] !== undefined && s !== "included").map((s) => `${s}+${this.marks[s]}ms`);
    if (this.marks.included !== undefined) parts.push(`included+${this.marks.included}ms`);
    const k = this.ledgersLater();
    parts.push(k !== null ? `L(${this.ledger}+${k})` : "L(?)");
    return `fill timing: ${parts.join(" ")}`;
  }
}

/** Nearest-rank percentile of a list of numbers (p in 0..100); null for an empty list. */
export function percentile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * v.length));
  return v[Math.min(rank, v.length) - 1];
}

/** The last `size` fills: total time (trigger ledger seen -> included) and ledgers later; p50 / p90 of each. */
export class FillStats {
  constructor(size = 20) {
    this.size = size;
    this.items = [];
  }

  add(totalMs, ledgers) {
    this.items.push({ totalMs, ledgers });
    if (this.items.length > this.size) this.items.shift();
  }

  summary() {
    const ms = this.items.map((x) => x.totalMs);
    const l = this.items.map((x) => x.ledgers).filter((x) => x !== null && x !== undefined);
    return {
      fills: this.items.length,
      p50_ms: percentile(ms, 50),
      p90_ms: percentile(ms, 90),
      p50_ledgers: percentile(l, 50),
      p90_ledgers: percentile(l, 90),
      next_ledger_share: l.length ? Math.round((100 * l.filter((x) => x <= 1).length) / l.length) : null,
    };
  }
}

// ---------------------------------------------------------------------------
// Reads spread over the RPC servers: the one that answers soonest
// ---------------------------------------------------------------------------

/** Exponentially weighted moving average (e.g. of an RPC server's answer time). */
export class Ewma {
  constructor(alpha = 0.2, initial = null) {
    this.alpha = alpha;
    this.value = initial;
  }

  add(x) {
    this.value = this.value === null ? x : this.value + this.alpha * (x - this.value);
    return this.value;
  }
}

/**
 * The server a read should go to: of the usable ones, the one expected to answer soonest (time waiting for its rate
 * limit + its usual answer time). `servers`: [{ usable, waitMs, latencyMs }] (latencyMs null = not measured yet:
 * counted as `unknownMs`). Ties go to the lower index (the preferred server). -1 if none is usable.
 */
export function pickReadServer(servers, unknownMs = 1000) {
  let best = -1;
  let bestT = Infinity;
  servers.forEach((s, i) => {
    if (!s.usable) return;
    const t = Math.max(0, s.waitMs || 0) + (s.latencyMs ?? unknownMs);
    if (t < bestT) {
      bestT = t;
      best = i;
    }
  });
  return best;
}

// ---------------------------------------------------------------------------
// Horizon ledger stream (server-sent events)
// ---------------------------------------------------------------------------

/**
 * Splits a server-sent-events text buffer into complete events. Returns { events: [{ id, event, data }], rest }
 * (`rest`: an incomplete event to keep for the next chunk). Comment lines (":...") are ignored.
 */
export function parseSse(buffer) {
  const text = buffer.replace(/\r\n/g, "\n");
  const blocks = text.split("\n\n");
  const rest = blocks.pop();
  const events = [];
  for (const b of blocks) {
    const ev = { id: null, event: "message", data: "" };
    let any = false;
    for (const line of b.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const i = line.indexOf(":");
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "data") ev.data += (ev.data ? "\n" : "") + value;
      else if (field === "id") ev.id = value;
      else if (field === "event") ev.event = value;
      else continue;
      any = true;
    }
    if (any) events.push(ev);
  }
  return { events, rest };
}

/** The ledger sequence in a Horizon /ledgers stream event, or null (Horizon sends "hello" / keep-alive events too). */
export function ledgerFromSse(ev) {
  if (!ev || !ev.data || ev.data === '"hello"' || ev.data === "hello") return null;
  try {
    const j = JSON.parse(ev.data);
    const n = Number(j && j.sequence);
    return Number.isInteger(n) && n > 0 ? { sequence: n, closedAt: j.closed_at ? Date.parse(j.closed_at) : null } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Prepared routes: the shape of the best route for a pair, reused for a fill of a similar size
// ---------------------------------------------------------------------------

/** Cache key of a route shape: the pair and the size class of the fill (powers of two). */
export function shapeKey(tin, tout, fill) {
  const f = BigInt(fill);
  return `${tin}|${tout}|${f > 0n ? f.toString(2).length : 0}`;
}

/** The amounts for `fill` split by the shares (basis points summing to 10000) of a prepared shape; the rest goes to the first part. */
export function scaleShares(sharesBps, fill) {
  const f = BigInt(fill);
  const amounts = sharesBps.map((s) => (f * BigInt(s)) / 10_000n);
  const used = amounts.reduce((a, b) => a + b, 0n);
  if (amounts.length) amounts[0] += f - used;
  return amounts;
}

/** Shares in basis points of each part's amount in a route of `total` (inverse of scaleShares, for the cache). */
export function sharesOf(amounts, total) {
  const t = BigInt(total);
  if (t <= 0n) return amounts.map(() => 0);
  const s = amounts.map((a) => Number((BigInt(a) * 10_000n) / t));
  const used = s.reduce((a, b) => a + b, 0);
  if (s.length) s[0] += 10_000 - used;
  return s;
}

// ---------------------------------------------------------------------------
// Main-loop watchdog
// ---------------------------------------------------------------------------

/**
 * Watches the main loop: `stage(name)` when it moves to another step, `progress()` when work finishes (an RPC answer).
 * `check()` (called every few seconds) reports a stall once per stall when nothing happened for `stallMs`, and then
 * keeps `safe()` true for `safeMs`: the fast paths are off and the keeper runs on plain RPC polling.
 */
export class LoopWatch {
  constructor({ stallMs = 60_000, safeMs = 600_000, now = Date.now } = {}) {
    this.stallMs = stallMs;
    this.safeMs = safeMs;
    this.now = now;
    this.lastAt = now();
    this.stageName = "start";
    this.stageAt = this.lastAt; // when the current stage began
    this.stalls = 0;
    this.safeUntil = 0;
    this.reported = false;
  }

  stage(name) {
    if (name !== this.stageName) this.stageAt = this.now();
    this.stageName = name;
    this.progress();
  }

  progress() {
    this.lastAt = this.now();
    this.reported = false;
  }

  safe() {
    return this.now() < this.safeUntil;
  }

  /** { stage, stalledMs } once per stall, else null. */
  check() {
    const at = this.now();
    const d = at - this.lastAt;
    if (d < this.stallMs || this.reported) return null;
    this.reported = true;
    this.stalls++;
    this.safeUntil = at + this.safeMs;
    return { stage: this.stageName, stalledMs: d };
  }
}

// ---------------------------------------------------------------------------
// Price board: venue quotes for every allowed pair, kept warm ahead of the orders
// ---------------------------------------------------------------------------

const BOARD_RANK = { hot: 0, active: 1, cold: 2 };

/**
 * Which pair directions to quote again on this ledger. dirs: [{ key, priority: "hot" | "active" | "cold",
 * lastLedger (0 = never), cost (quotes it takes) }]. Due: hot every ledger, active every `activeEvery`, cold every
 * `coldEvery` (never quoted: due at once). The due ones go hot first, then the most overdue, while their cost fits
 * in `maxQuotes` (one that alone is dearer than the budget still goes when nothing else was picked).
 */
export function boardPlan(dirs, { ledger, maxQuotes = 10, activeEvery = 2, coldEvery = 12 } = {}) {
  const every = { hot: 1, active: activeEvery, cold: coldEvery };
  const due = dirs
    .filter((d) => !d.lastLedger || ledger - d.lastLedger >= (every[d.priority] ?? coldEvery))
    .map((d) => ({ ...d, overdue: d.lastLedger ? ledger - d.lastLedger - (every[d.priority] ?? coldEvery) : Infinity }))
    .sort((a, b) => (BOARD_RANK[a.priority] ?? 2) - (BOARD_RANK[b.priority] ?? 2) || b.overdue - a.overdue);
  const pick = [];
  let used = 0;
  for (const d of due) {
    const c = Math.max(1, d.cost || 1);
    if (used + c > maxQuotes && pick.length) continue;
    pick.push(d);
    used += c;
  }
  return pick;
}

/** The best quote among sources: [[label, quote|null], ...] -> { label, q } or null. */
export function bestQuote(quotes) {
  let best = null;
  for (const [label, q] of quotes) {
    if (q === null || q === undefined) continue;
    const v = BigInt(q);
    if (v > 0n && (!best || v > best.q)) best = { label, q: v };
  }
  return best;
}

/**
 * May a fill use the board's best venue as a single leg, without a route search? Only with a fresh entry (younger
 * than maxAgeMs), a best venue, and a fill no larger than `mult` times the board's reference amount (larger fills
 * move the price enough that a split over pools can pay more).
 */
export function fastRouteOk(entry, fill, { now = Date.now(), maxAgeMs = 90_000, mult = 5 } = {}) {
  if (!entry || !entry.best || !entry.ref || entry.ref <= 0n) return false;
  if (now - entry.at > maxAgeMs) return false;
  const f = BigInt(fill);
  return f > 0n && f <= entry.ref * BigInt(Math.max(1, Math.round(mult)));
}
/**
 * How a fill may use the price board: "board" (a fresh entry: its best venue as a single leg, one quote),
 * "quick" (no entry, or a stale one: every venue of the pair quoted ONCE at the real amount, in parallel, and the best
 * one as a single leg; no route search), or null (too large for a single leg: the route search runs).
 * The size limit is `mult` times the reference amount: the entry's own (any age), else `refHint` (the reference
 * amount known from the other direction); with neither the fill is taken as small (a new coin with no board yet).
 */
export function boardMode(entry, fill, { now = Date.now(), maxAgeMs = 90_000, mult = 5, refHint = null } = {}) {
  const f = BigInt(fill);
  if (f <= 0n) return null;
  const ref = entry && entry.ref > 0n ? entry.ref : refHint && refHint > 0n ? refHint : null;
  if (ref && f > ref * BigInt(Math.max(1, Math.round(mult)))) return null;
  if (entry && entry.best && entry.ref > 0n && now - entry.at <= maxAgeMs) return "board";
  return "quick";
}

/**
 * The same signed transaction sent to several RPC servers at once (same hash: it can be applied once at most).
 * tasks[i]: a promise of the i-th server's sendTransaction answer (index 0 = the usual server). Resolves with the
 * first answer that says the network took it (PENDING, or DUPLICATE: already queued through another server). If
 * none does, it waits for every answer (but at most `graceMs` after the first one) and gives the first server's
 * answer if it has one, else any answer; it throws only when every server threw.
 * Resolves { res, idx, answers } (answers: how many servers had answered by then).
 */
export function firstAccepted(tasks, { graceMs = 3000, accepted = (r) => r && (r.status === "PENDING" || r.status === "DUPLICATE") } = {}) {
  return new Promise((resolve, reject) => {
    const n = tasks.length;
    if (!n) return reject(new Error("no server to send to"));
    const got = new Array(n).fill(undefined); // { ok, value } | { ok: false, error }
    let settled = 0;
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const answered = got.map((g, i) => [g, i]).filter(([g]) => g && g.ok);
      const pick = answered.find(([, i]) => i === 0) || answered[0];
      if (pick) return resolve({ res: pick[0].value, idx: pick[1], answers: settled });
      const err = got.find((g) => g && !g.ok);
      reject(err ? err.error : new Error("no server answered"));
    };
    tasks.forEach((p, i) => {
      Promise.resolve(p).then(
        (value) => {
          if (done) return;
          got[i] = { ok: true, value };
          settled++;
          if (accepted(value)) {
            done = true;
            clearTimeout(timer);
            return resolve({ res: value, idx: i, answers: settled });
          }
          if (settled === n) return finish();
          if (!timer) timer = setTimeout(finish, graceMs);
        },
        (error) => {
          if (done) return;
          got[i] = { ok: false, error };
          settled++;
          if (settled === n) return finish();
          // a server that threw is no answer: the others are still waited for (each has its own timeout)
        },
      );
    });
  });
}

/**
 * Which source announces a new ledger first: Horizon's ledger stream or the RPC (getLatestLedger). seen(seq,
 * source, at, closedAt) is called for every sighting (closedAt: the ledger's close time if the source gives it, ms;
 * Horizon gives it to the second). summary() over the ledgers since the last reset: how often each source was first,
 * its delay after the close (p50/p90; the close time is whole seconds, so this reads up to 1 s high), and by how
 * much the RPC came before (+) or after (-) the stream when both saw a ledger.
 */
export class LedgerRace {
  constructor({ keep = 400 } = {}) {
    this.keep = keep;
    this.ledgers = new Map(); // seq -> { stream, rpc, closedAt }
    this.recent = []; // the last `keep` ledgers both sources saw: rpc - stream (ms)
  }
  seen(seq, source, at, closedAt = null) {
    if (!(seq > 0) || (source !== "stream" && source !== "rpc")) return;
    let e = this.ledgers.get(seq);
    if (!e) {
      e = { stream: null, rpc: null, closedAt: null };
      this.ledgers.set(seq, e);
      if (this.ledgers.size > this.keep) this.ledgers.delete(this.ledgers.keys().next().value);
    }
    if (closedAt && !e.closedAt) e.closedAt = closedAt;
    if (e[source] !== null) return; // only the first sighting counts
    e[source] = at;
    if (e.stream !== null && e.rpc !== null) {
      this.recent.push(e.stream - e.rpc);
      if (this.recent.length > this.keep) this.recent.shift();
    }
  }
  /** Has the RPC been first often enough lately (>= minShare of the last `window` ledgers both saw) to poll it? */
  rpcUseful({ window = 60, minShare = 0.1, minSamples = 20 } = {}) {
    const r = this.recent.slice(-window);
    if (r.length < minSamples) return true; // not known yet: keep measuring
    return r.filter((d) => d > 0).length / r.length >= minShare;
  }
  summary() {
    const all = [...this.ledgers.values()];
    const both = all.filter((e) => e.stream !== null && e.rpc !== null);
    const lead = both.map((e) => e.stream - e.rpc).sort((a, b) => a - b);
    const delay = (src) =>
      all
        .filter((e) => e[src] !== null && e.closedAt)
        .map((e) => e[src] - e.closedAt)
        .sort((a, b) => a - b);
    const q = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : null);
    const ds = delay("stream");
    const dr = delay("rpc");
    return {
      ledgers: all.length,
      both: both.length,
      stream_first: both.filter((e) => e.stream < e.rpc).length,
      rpc_first: both.filter((e) => e.rpc < e.stream).length,
      only_stream: all.filter((e) => e.stream !== null && e.rpc === null).length,
      only_rpc: all.filter((e) => e.rpc !== null && e.stream === null).length,
      rpc_lead_p50_ms: q(lead, 0.5),
      rpc_lead_p10_ms: q(lead, 0.1),
      rpc_lead_p90_ms: q(lead, 0.9),
      stream_after_close_p50_ms: q(ds, 0.5),
      stream_after_close_p90_ms: q(ds, 0.9),
      rpc_after_close_p50_ms: q(dr, 0.5),
      rpc_after_close_p90_ms: q(dr, 0.9),
    };
  }
  reset() {
    this.ledgers.clear();
  }
}
// ---------------------------------------------------------------------------
// Oracle price band: a pool whose price is far from the oracle's (a testnet pool nobody arbitrages) is not used
// ---------------------------------------------------------------------------

/**
 * The oracle's exchange rate in raw units: how many raw units of `tout` one raw unit of `tin` is worth.
 * pIn, pOut: the oracle's prices of the two tokens (same oracle, so its own decimals cancel out); decIn, decOut:
 * the tokens' decimals. Null if a price is missing or not positive.
 */
export function oracleRate(pIn, pOut, decIn = 7, decOut = 7) {
  const a = Number(pIn);
  const b = Number(pOut);
  if (!(a > 0) || !(b > 0)) return null;
  return (a / b) * 10 ** (Number(decOut) - Number(decIn));
}

/**
 * Is a quote (amountIn of tin -> amountOut of tout, raw units) within the band around the oracle rate? The deviation is
 * symmetric (max(pool/oracle, oracle/pool) - 1), so 0.60 vs 0.127 is 372% whichever way the pair is written.
 * The band can be one-sided: a quote that pays MORE than the oracle rate (better for whoever sells tin) may be up to
 * favorBps off, one that pays less up to maxBps. Without favorBps both sides are maxBps.
 * Returns { ok, implied, devBps, favorable }.
 */
export function bandCheck(amountIn, amountOut, rate, maxBps, favorBps = maxBps) {
  const i = Number(amountIn);
  const o = Number(amountOut);
  if (!(i > 0) || !(o > 0) || !(rate > 0)) return { ok: false, implied: null, devBps: null, favorable: false };
  const implied = o / i;
  const dev = Math.max(implied / rate, rate / implied) - 1;
  const devBps = Math.round(dev * 10_000);
  const favorable = implied > rate;
  return { ok: devBps <= (favorable ? Math.max(maxBps, favorBps) : maxBps), implied, devBps, favorable };
}

/**
 * The price shown in a log line: the coin's price in USDC when one side is USDC, else tout per tin; from a raw rate
 * (tout units per tin unit) and the decimals.
 */
export function shownPrice(rate, tinIsUsdc, decIn = 7, decOut = 7) {
  if (!(rate > 0)) return null;
  const human = rate * 10 ** (Number(decIn) - Number(decOut)); // whole tout per whole tin
  return tinIsUsdc ? 1 / human : human;
}

/**
 * Crossing two orders: the price range both limits allow ([lo, hi], X per 1 Y scaled by `scale`) cut to the oracle
 * band around pOracle (same units). Returns { lo, hi, p } with p = the oracle price kept inside the range, or null
 * when the limits and the band do not meet (no cross).
 */
export function crossBand(lo, hi, pOracle, maxBps) {
  const p = BigInt(pOracle);
  if (p <= 0n) return null;
  const b = BigInt(Math.max(0, Math.round(maxBps)));
  const bandLo = (p * 10_000n) / (10_000n + b);
  const bandHi = (p * (10_000n + b)) / 10_000n;
  const l = lo > bandLo ? lo : bandLo;
  const h = hi < bandHi ? hi : bandHi;
  if (l > h) return null;
  return { lo: l, hi: h, p: p < l ? l : p > h ? h : p };
}

/**
 * The best quote, with one preferred source (the reference pool kept at the oracle price): it is taken when it
 * pays at most preferBps less than the best one. quotes: [[label, q|null], ...] -> { label, q } or null.
 */
export function preferQuote(quotes, prefer = null, preferBps = 0) {
  const best = bestQuote(quotes);
  if (!best || !prefer || best.label === prefer) return best;
  const p = quotes.find(([l]) => l === prefer);
  if (!p || p[1] === null || p[1] === undefined) return best;
  const q = BigInt(p[1]);
  return q > 0n && q * 10_000n >= best.q * (10_000n - BigInt(Math.max(0, Math.round(preferBps)))) ? { label: prefer, q } : best;
}

/**
 * The oracle band's reference price of one token, from the oracle's latest answer `e` ({ price (bigint | null), ts })
 * and the newest price it ever gave `last` ({ price, ts } | undefined): a fresh price (at most maxAgeSec old) first;
 * else, for a USD stablecoin (oneUsd = the oracle's 1.0, else null), 1.0; else the newest price at most fallbackSec
 * old. Returns { price, src, ageSec } or {} when there is none (the pair is then closed).
 */
export function tokenReference(e, last, { now, maxAgeSec = 600, fallbackSec = 1800, oneUsd = null } = {}) {
  const ok = (x) => x && x.price !== null && x.price !== undefined && BigInt(x.price) > 0n && Number.isFinite(Number(x.ts));
  const age = (x) => Math.max(0, now - Number(x.ts));
  if (ok(e) && age(e) <= maxAgeSec) return { price: BigInt(e.price), src: "oracle", ageSec: Math.round(age(e)) };
  if (oneUsd !== null && oneUsd !== undefined && BigInt(oneUsd) > 0n) return { price: BigInt(oneUsd), src: "stablecoin 1.0", ageSec: 0 };
  const best = [e, last].filter(ok).sort((a, b) => Number(b.ts) - Number(a.ts))[0];
  if (best && age(best) <= fallbackSec) return { price: BigInt(best.price), src: `oracle price ${Math.round(age(best) / 60)} min old`, ageSec: Math.round(age(best)) };
  return {};
}

// ---------------------------------------------------------------------------
// Exchange prices: a second reference for the band, next to the oracle. Public tickers, no keys. A coin's exchange
// price is the median of the sources that answered recently, and only when at least minSources did and they agree.

/** The real-world symbol of a coin for the exchanges: XLM as is, Iora's testnet coins "i" + symbol (iBTC -> BTC). */
export function cexSymbol(name) {
  if (name === "XLM") return "XLM";
  const m = /^i([A-Z0-9]{2,10})$/.exec(name ?? "");
  return m ? m[1] : null;
}

/** Kraken names Bitcoin XBT. */
const krakenBase = (s) => (s === "BTC" ? "XBT" : s);

/** The ticker URL of one source for one symbol (USD, or USDT where the exchange has no USD market). */
export const CEX_SOURCES = {
  coinbase: (s) => `https://api.exchange.coinbase.com/products/${s}-USD/ticker`,
  kraken: (s) => `https://api.kraken.com/0/public/Ticker?pair=${krakenBase(s)}USD`,
  bitstamp: (s) => `https://www.bitstamp.net/api/v2/ticker/${s.toLowerCase()}usd/`,
  okx: (s) => `https://www.okx.com/api/v5/market/ticker?instId=${s}-USDT`,
  binance: (s) => `https://api.binance.com/api/v3/ticker/price?symbol=${s}USDT`,
};

/** The last price in one source's ticker answer, or null. */
export function parseTicker(source, j) {
  let v;
  if (source === "coinbase" || source === "binance") v = j?.price;
  else if (source === "kraken") v = j && !(j.error && j.error.length) && j.result ? Object.values(j.result)[0]?.c?.[0] : undefined;
  else if (source === "bitstamp") v = j?.last;
  else if (source === "okx") v = j?.data?.[0]?.last;
  const p = Number(v);
  return Number.isFinite(p) && p > 0 ? p : null;
}

/**
 * One coin's exchange price from its quotes { source: { price, at (ms) } }: the median of those at most maxAgeSec
 * old, when at least minSources are and they are at most maxSpreadBps apart. -> { usd, n, spreadBps } or { why }.
 */
export function cexPrice(quotes, { now, maxAgeSec = 90, minSources = 2, maxSpreadBps = 200 } = {}) {
  const v = Object.values(quotes ?? {})
    .filter((q) => q && q.price > 0 && now - q.at <= maxAgeSec * 1000)
    .map((q) => q.price)
    .sort((a, b) => a - b);
  if (v.length < minSources) return { why: `${v.length} of ${minSources} exchanges answered` };
  const mid = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  const spreadBps = Math.round(((v[v.length - 1] - v[0]) / mid) * 10_000);
  if (spreadBps > maxSpreadBps) return { why: `the exchanges disagree by ${(spreadBps / 100).toFixed(1)}%` };
  return { usd: mid, n: v.length, spreadBps };
}

/** How far apart two rates are, in bps of the smaller one (both > 0), else null. */
export function rateGapBps(a, b) {
  if (!(a > 0) || !(b > 0)) return null;
  return Math.round((Math.max(a / b, b / a) - 1) * 10_000);
}

/**
 * TTL upkeep of a chained factory bucket: where each page of `page` entries starts (null = the head), without a read
 * when it can be known: a bucket of at most one page starts at its head; a longer one reuses the last round's list
 * (`cached`: { last, len, froms }) while its newest entry and its length are unchanged. null: the bucket must be read.
 */
export function ttlPageStarts(cached, last, len, page = 40) {
  if (Number(len) <= page) return [null];
  if (cached && cached.last === String(last) && cached.len === Number(len) && Array.isArray(cached.froms)) return cached.froms;
  return null;
}

// ---------------------------------------------------------------------------
// The Blend pool's cash. A fill of an order whose sold token sits on Blend first withdraws it from the pool: a
// version 7+ vault withdraws the fill less what it already holds of the token (`hold_sold`), the legacy order vault
// the whole fill. Blend v2 refuses a withdrawal after which the reserve's utilization, rounded up to 7 decimals,
// would be 100% or more (#1207 InvalidUtilRate; pool/src/pool/actions.rs apply_withdraw, reserve.rs
// require_utilization_below_100). So the fills sent in one ledger may together take at most the reserve's cash
// (supply - debt), less a small margin; the rest waits for cash.
// ---------------------------------------------------------------------------

/**
 * The reference pool setting: { pool, venue }. The keeper's own settings (REF_POOL, REF_VENUE) win; else
 * testnet/ref-pool.env, whose keys are POOL or REF_POOL (the file written by create-ref-pool.sh uses REF_POOL) and
 * VENUE. A venue is compared by its base name: "aquarius-concentrated" is the Aquarius venue.
 */
export function refPoolSetting(cfg = {}, refEnv = {}) {
  const pool = String(cfg.REF_POOL || refEnv.POOL || refEnv.REF_POOL || "").trim();
  const venue = String(cfg.REF_VENUE || refEnv.VENUE || "").trim().toLowerCase().split("-")[0];
  return { pool, venue };
}

/** The largest of the quotes given (bigint; null or undefined ones are left out), 0n when there is none. */
export function bestSeen(...quotes) {
  let best = 0n;
  for (const q of quotes) if (typeof q === "bigint" && q > best) best = q;
  return best;
}

/** Blend v2 InvalidUtilRate: for a fill, the pool has no cash for the withdrawal it starts with. */
export const BLEND_NO_CASH = 1207;

/** A fill that failed with this code waits for cash: no route retry, no rest, no failure count, no per-order notice. */
export const isCashShortage = (code) => code === BLEND_NO_CASH;

const R7 = 10_000_000n;
const R12 = 1_000_000_000_000n;
const YEAR_SEC = 31_536_000n;
const ceilDiv = (a, b) => (a + b - 1n) / b;

/** Blend v2 borrow rate (7 decimals) at utilization u7 (7 decimals) and ir_mod (7 decimals), as calc_accrual (interest.rs). */
export function blendBorrowRate(config, u7, irMod = R7) {
  const c = (k) => BigInt(config?.[k] ?? 0);
  const util = c("util");
  const ir = BigInt(irMod ?? R7);
  const u = BigInt(u7);
  if (util <= 0n) return 0n;
  if (u <= util) return ceilDiv((c("r_base") + ceilDiv(c("r_one") * u, util)) * ir, R7);
  const kink = 9_500_000n;
  if (u <= kink) return ceilDiv((c("r_base") + c("r_one") + ceilDiv(c("r_two") * (u - util), kink - util)) * ir, R7);
  return ceilDiv(c("r_three") * (u - kink), 500_000n) + ceilDiv((c("r_base") + c("r_one") + c("r_two")) * ir, R7);
}

/**
 * The cash of a Blend reserve as `get_reserve` returns it (read by simulation, so accrued to that ledger): supply
 * and debt rounded as Blend rounds them, `cash` = supply - debt, `util` (7 decimals, capped at 100%) and `max`,
 * what fills may take in all and still pass `aheadSec` seconds later. The margin covers Blend's rounding (the
 * utilization rounded up must stay below 100%: about 1e-7 of the debt, plus one b_token and one stroop) and the
 * interest that accrues meanwhile (all of it, although only the backstop's share comes out of the cash).
 */
export function blendCash(reserve, { aheadSec = 60 } = {}) {
  const d = reserve.data;
  const bRate = BigInt(d.b_rate);
  const supply = (BigInt(d.b_supply) * bRate) / R12;
  const debt = ceilDiv(BigInt(d.d_supply) * BigInt(d.d_rate), R12);
  const cash = supply - debt;
  const util = debt === 0n ? 0n : debt >= supply ? R7 : ceilDiv(debt * R7, supply);
  const rate = blendBorrowRate(reserve.config, util, d.ir_mod ?? R7);
  const interest = ceilDiv(debt * rate * BigInt(Math.max(0, Math.round(aheadSec))), R7 * YEAR_SEC);
  const margin = ceilDiv(debt, R7 - 1n) + interest + ceilDiv(bRate, R12) + 1n;
  return { supply, debt, cash, util, margin, max: cash > margin ? cash - margin : 0n };
}

/**
 * The budget per (pool, token) that every fill the keeper sends shares: the reserve's `max` read once per scan,
 * less what fills of this scan have reserved (about to be sent, or in flight) and what fills that went through
 * after the read still take. A lane reserves before it sends and releases what it did not use, so the fills sent
 * in one ledger never add up to more than the cash. Amounts are what each fill withdraws from Blend.
 */
export class CashBudget {
  constructor() {
    this.keys = new Map(); // key -> { scan, ledger, cash, pending: Map(id -> amount), done: [{ amount, ledger, scan }], exhausted }
    this.seq = 0;
  }

  entry(key) {
    let e = this.keys.get(key);
    if (!e) {
      e = { scan: -1, ledger: 0, cash: null, pending: new Map(), done: [], exhausted: false };
      this.keys.set(key, e);
    }
    return e;
  }

  /** True when `key` has no read for scan `scan` yet. */
  needsRead(key, scan) {
    const e = this.keys.get(key);
    return !e || e.scan !== scan;
  }

  /** A read of the reserve (a `blendCash` result) as of `ledger`, for scan `scan`. Fills written up to that ledger are in it. */
  setRead(key, scan, ledger, cash) {
    const e = this.entry(key);
    e.scan = scan;
    e.ledger = Number(ledger) || 0;
    e.cash = cash;
    e.exhausted = false;
    // A fill whose ledger is unknown stays counted until the read two scans later.
    e.done = e.done.filter((x) => (x.ledger ? x.ledger > e.ledger : x.scan >= scan - 1));
  }

  /** The read of `key` ({ supply, debt, cash, util, margin, max }) or null. */
  read(key) {
    return this.keys.get(key)?.cash ?? null;
  }

  /** What fills may still take now; null before the first read. */
  available(key) {
    const e = this.keys.get(key);
    if (!e || !e.cash) return null;
    if (e.exhausted) return 0n;
    let a = e.cash.max;
    for (const v of e.pending.values()) a -= v;
    for (const x of e.done) a -= x.amount;
    return a > 0n ? a : 0n;
  }

  /** Takes `amount` from the budget if it covers it: a ticket to release or settle later, else null. */
  reserve(key, amount) {
    const a = this.available(key);
    if (a === null || amount > a) return null;
    const id = ++this.seq;
    this.entry(key).pending.set(id, amount);
    return { key, id, amount };
  }

  /** The fill was not sent, or it failed: its amount is free again. */
  release(t) {
    if (t) this.keys.get(t.key)?.pending.delete(t.id);
  }

  /** The fill went through (written in `ledger`): its amount stays taken until a read at that ledger or later. */
  settle(t, ledger, scan) {
    if (!t) return;
    const e = this.keys.get(t.key);
    if (!e) return;
    e.pending.delete(t.id);
    e.done.push({ amount: t.amount, ledger: Number(ledger) || 0, scan });
  }

  /** The chain said the pool has no cash (#1207): nothing more is taken from this budget until the next read. */
  exhaust(key) {
    this.entry(key).exhausted = true;
  }
}

/**
 * Fill sizes to try against a cash budget (what fills may withdraw from Blend now): the given sizes whose
 * withdrawal fits (largest first), led by the largest piece the budget allows when that is larger. That piece is
 * all that is left if it fits; otherwise it keeps at least `minFill` in the order and is itself at least `minFill`
 * and `floor` (the vault's partial-fill rule; `floor`: the smallest fill the keeper sends). `idle`: what the vault
 * already holds of the token, which the fill does not withdraw. `whole`: the order fills only whole (a scheduled
 * part). Empty: nothing fits, the order waits for cash.
 */
export function cashSizes(sizes, { remaining, minFill, floor = minFill, budget, idle = 0n, whole = false }) {
  const need = (s) => (s > idle ? s - idle : 0n);
  const fits = sizes.filter((s) => need(s) <= budget);
  if (whole) return fits;
  let best = budget + idle;
  if (best >= remaining) best = remaining;
  else {
    if (remaining - best < minFill) best = remaining - minFill;
    if (best < minFill || best < floor) best = 0n;
  }
  return best > 0n && (fits.length === 0 || best > fits[0]) ? [best, ...fits] : fits;
}

/** A batch is worth sending only if its simulation fills at least one order (`fill_many` gives 0 for each that failed). */
export function batchWorthSending(values) {
  if (!Array.isArray(values)) return false;
  return values.some((x) => {
    try {
      return BigInt(x ?? 0) > 0n;
    } catch {
      return false;
    }
  });
}

/**
 * The orders that wait for cash, per (pool, token): for the status file and the notice. An order is marked every
 * time it waits for cash; it leaves when it fills or closes (`clear`), or when it has not been marked for
 * `expireMs` (it no longer waits: its price moved, it was cancelled, ...).
 */
export class CashWaitBoard {
  constructor({ expireMs = 60_000, noticeAfterMs = 60_000 } = {}) {
    this.expireMs = expireMs;
    this.noticeAfterMs = noticeAfterMs;
    this.keys = new Map(); // key -> { info, since, orders: Map(orderKey -> { amount, at }) }
    this.where = new Map(); // orderKey -> key
    this.noticed = new Map(); // key -> { since, info }: a waiting notice went out for this episode
  }

  /** `info`: { pool, asset, symbol, cash, util } (amounts in token units; util 7 decimals). */
  mark(key, info, orderKey, amount, now = Date.now()) {
    const prev = this.where.get(orderKey);
    if (prev && prev !== key) this.clear(orderKey);
    let e = this.keys.get(key);
    if (!e) {
      e = { info: {}, since: now, orders: new Map() };
      this.keys.set(key, e);
    }
    e.info = { ...e.info, ...info };
    e.orders.set(orderKey, { amount: BigInt(amount), at: now });
    this.where.set(orderKey, key);
  }

  clear(orderKey) {
    const key = this.where.get(orderKey);
    if (!key) return;
    this.where.delete(orderKey);
    const e = this.keys.get(key);
    if (!e) return;
    e.orders.delete(orderKey);
    if (!e.orders.size) this.keys.delete(key);
  }

  waiting(orderKey) {
    return this.where.has(orderKey);
  }

  sweep(now = Date.now()) {
    for (const [key, e] of this.keys) {
      for (const [ok, o] of e.orders) {
        if (now - o.at > this.expireMs) {
          e.orders.delete(ok);
          this.where.delete(ok);
        }
      }
      if (!e.orders.size) this.keys.delete(key);
    }
  }

  /** For status.json: { key: { pool, asset, symbol, orders, amount, cash, util, since } }; `fmt` shows an amount. */
  summary(fmt = (v) => String(v), now = Date.now()) {
    this.sweep(now);
    const out = {};
    for (const [key, e] of this.keys) {
      let amount = 0n;
      for (const o of e.orders.values()) amount += o.amount;
      out[key] = {
        pool: e.info.pool ?? null,
        asset: e.info.asset ?? null,
        symbol: e.info.symbol ?? null,
        orders: e.orders.size,
        amount: fmt(amount),
        cash: e.info.cash !== undefined && e.info.cash !== null ? fmt(e.info.cash) : null,
        util: e.info.util !== undefined && e.info.util !== null ? `${(Number(e.info.util) / 1e5).toFixed(2)}%` : null,
        since: new Date(e.since).toISOString(),
      };
    }
    return out;
  }

  /**
   * The notices due now: { kind: "wait", key, orders, amount, info, since } for every key that has waited at least
   * `noticeAfterMs` (the caller sends it at most hourly per key), and once { kind: "ok", key, info, waitedMs } for a
   * key whose wait ended after a waiting notice.
   */
  notices(now = Date.now()) {
    this.sweep(now);
    const out = [];
    for (const [key, e] of this.keys) {
      if (now - e.since < this.noticeAfterMs) continue;
      let amount = 0n;
      for (const o of e.orders.values()) amount += o.amount;
      out.push({ kind: "wait", key, orders: e.orders.size, amount, info: e.info, since: e.since });
      if (!this.noticed.has(key)) this.noticed.set(key, { since: e.since, info: e.info });
    }
    for (const [key, n] of this.noticed) {
      if (this.keys.has(key)) continue;
      out.push({ kind: "ok", key, info: n.info, waitedMs: now - n.since });
      this.noticed.delete(key);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Standby keeper (KEEPER_ROLE=standby): a second keeper with a key of its own. It fills only what has stayed
// fillable for STANDBY_GRACE_LEDGERS ledgers: what the primary keeper missed, or everything while it is down. The
// two never talk; each reads the chain. Filling is open to anyone and the vault refuses a second fill of the same
// order or part, so the most a race between the two can cost is one transaction fee.
// ---------------------------------------------------------------------------

const G_ADDRESS = /^G[A-Z2-7]{55}$/;

/**
 * The keeper's role from its settings: { ok: true, role, standby, grace, primary, warn } or { ok: false, error }.
 * - KEEPER_ROLE: "primary" (the default) or "standby". Anything else is refused, so that a typo cannot start a
 *   second primary keeper.
 * - STANDBY_GRACE_LEDGERS (standby only): how many ledgers an order must stay fillable before the standby sends;
 *   default 12 (about a minute). 0 sends at once (a race drill on testnet).
 * - PRIMARY_KEEPER (standby only, required): the primary keeper's G address. A standby with that very key would
 *   collide with the primary on sequence numbers, so it refuses to start.
 * `own`: this keeper's address. `isAddress` checks an address fully (keeper.js passes the SDK's check); by default
 * only its shape is checked. A primary ignores the standby settings, as before they existed.
 */
export function roleSettings(cfg = {}, own = "", isAddress = (a) => G_ADDRESS.test(a)) {
  const raw = String(cfg.KEEPER_ROLE ?? "").trim();
  const role = raw.toLowerCase() || "primary";
  if (role !== "primary" && role !== "standby") return { ok: false, error: `KEEPER_ROLE=${raw} is not a role (primary or standby)` };
  const primary = String(cfg.PRIMARY_KEEPER ?? "").trim();
  if (role === "primary") {
    const warn = primary && primary !== own ? `PRIMARY_KEEPER names another key (${primary}) but KEEPER_ROLE is not standby: this keeper runs as the primary` : null;
    return { ok: true, role, standby: false, grace: 0, primary: primary || null, warn };
  }
  const g = String(cfg.STANDBY_GRACE_LEDGERS ?? "").trim();
  const grace = g === "" ? 12 : Number(g);
  if (!Number.isInteger(grace) || grace < 0 || grace > 17_280) {
    return { ok: false, error: `STANDBY_GRACE_LEDGERS=${g} is not a whole number of ledgers from 0 to 17280` };
  }
  if (!primary) return { ok: false, error: "KEEPER_ROLE=standby needs PRIMARY_KEEPER (the primary keeper's G address)" };
  if (!isAddress(primary)) return { ok: false, error: `PRIMARY_KEEPER=${primary} is not a valid G address` };
  if (primary === own) {
    return { ok: false, error: "PRIMARY_KEEPER is this keeper's own address: a standby needs a key of its own (the same key collides with the primary on sequence numbers)" };
  }
  return { ok: true, role, standby: true, grace, primary, warn: null };
}

/**
 * Standby: since which ledger each order (or crossing pair) has been fillable. `see` is called every time its fill
 * simulates fine; it is due once it has been fillable for `grace` ledgers. The clock starts again when the order
 * changed (`stamp`: someone filled part of it, its next part moved), and when it was not seen fillable for more than
 * `maxGap` ledgers (it may not have been fillable all that time). `drop` ends it: filled, closed or no longer
 * fillable. `--once` uses maxGap = Infinity: its two scans are a whole grace apart.
 */
export class GraceClock {
  constructor({ grace = 12, maxGap = null } = {}) {
    this.grace = Math.max(0, Number(grace) || 0);
    this.maxGap = maxGap ?? Math.max(3, Math.ceil(this.grace / 2));
    this.map = new Map(); // key -> { since, last, stamp }
  }

  /**
   * `key` is fillable at `ledger` in state `stamp`: { due, since, waited, left, at, first } (`at`: the ledger it is
   * due; `first`: the clock started with this sighting).
   * An unknown ledger (0, NaN) is never due and changes nothing. A ledger older than one seen before (a lagging RPC)
   * does not move the clock back.
   */
  see(key, ledger, stamp = "") {
    if (!(Number.isFinite(ledger) && ledger > 0)) return { due: false, since: null, waited: 0, left: this.grace, at: null, first: false };
    let e = this.map.get(key);
    const first = !e || e.stamp !== stamp || ledger - e.last > this.maxGap;
    if (first) {
      e = { since: ledger, last: ledger, stamp };
      this.map.set(key, e);
    } else if (ledger > e.last) e.last = ledger;
    const waited = e.last - e.since;
    return { due: waited >= this.grace, since: e.since, waited, left: Math.max(0, this.grace - waited), at: e.since + this.grace, first };
  }

  /** The clock of `key` ends (filled, closed, no longer fillable). */
  drop(key) {
    this.map.delete(key);
  }

  get size() {
    return this.map.size;
  }

  /** The latest start of the running clocks (when that one is due, all are); 0 when none runs. */
  latestSince() {
    let m = 0;
    for (const e of this.map.values()) if (e.since > m) m = e.since;
    return m;
  }

  /**
   * For status.json at `ledger`: { count, grace_ledgers, longest: [{ order, since_ledger, ledgers }] } (at most
   * `max`, the longest waits first; `label` shows a key). Clocks not seen for more than maxGap ledgers are removed
   * first: they would start again anyway.
   */
  summary(ledger, label = (k) => k, max = 10) {
    if (Number.isFinite(ledger) && ledger > 0) for (const [k, e] of this.map) if (ledger - e.last > this.maxGap) this.map.delete(k);
    const list = [...this.map].sort((a, b) => a[1].since - b[1].since).slice(0, max);
    return {
      count: this.map.size,
      grace_ledgers: this.grace,
      longest: list.map(([k, e]) => ({ order: label(k), since_ledger: e.since, ledgers: Math.max(0, (ledger || e.last) - e.since) })),
    };
  }
}

/** An order's status as the contract returns it (["Open"], { tag: "Open" } or "Open", by SDK version), as a name. */
export function statusName(s) {
  if (Array.isArray(s)) return String(s[0]);
  if (s && typeof s === "object" && "tag" in s) return String(s.tag);
  return String(s);
}

/**
 * Contract errors that, in the simulation of a fill run again right after it failed ON CHAIN, mean that someone
 * else filled the order first: OrderNotFound (3), OrderNotOpen (4), FillTooLarge (7: less is left than the fill
 * needs) and TooEarly (31: the scheduled part was filled and the next one is not due yet).
 */
export const RACE_LOST_CODES = Object.freeze([3, 4, 7, 31]);

/**
 * Did the order move on since `before`, the copy a fill was sized from? `after`: the order read again now, null when
 * it is gone (OrderNotFound), undefined when it could not be read. The reason, or null (unchanged, or unknown).
 */
export function orderMovedOn(before, after) {
  if (after === null) return "the order is gone";
  if (!after || typeof after !== "object" || !before) return null;
  if (after.status !== undefined && statusName(after.status) !== "Open") return `the order is no longer open (${statusName(after.status)})`;
  try {
    if (BigInt(after.filled_in) > BigInt(before.filled_in)) return "the order was filled further";
    if (BigInt(after.amount_in) !== BigInt(before.amount_in)) return "the order changed";
  } catch {
    return null;
  }
  return null;
}
