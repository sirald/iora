// Backup USD prices for the Iora price bot (TESTNET), used only while the oracle (Reflector) has no fresh price.
// Two public APIs without keys are asked: Coinbase (spot price) and CoinGecko (simple price). A coin gets a backup
// price only when at least FALLBACK_MIN_SOURCES of them answered and they agree within FALLBACK_MAX_SPREAD; the
// price is then their median. Otherwise the coin has no price and its pool is left alone, as before.
// combine() is pure (tested in test/fallback.test.js); fetchQuotes() does the network calls.

/** The real-world symbol of a pool coin: Iora's testnet coins are named "i" + symbol (iBTC -> BTC). */
export function symbolOf(name) {
  if (name === "USDC" || name === "XLM") return name;
  const m = /^i([A-Z0-9]{2,10})$/.exec(name ?? "");
  return m ? m[1] : null;
}

// CoinGecko asks by id, not by symbol.
export const GECKO_IDS = { BTC: "bitcoin", ETH: "ethereum", SOL: "solana", AVAX: "avalanche-2", XRP: "ripple", XLM: "stellar", USDC: "usd-coin" };

/**
 * quotes: [{ source, price }] (USD per unit; bad entries are ignored).
 * Returns { price, sources, spread } or { price: null, why }.
 */
export function combine(quotes, { minSources = 2, maxSpread = 0.01 } = {}) {
  const ok = (quotes ?? []).filter((q) => q && Number.isFinite(q.price) && q.price > 0);
  if (ok.length < minSources) return { price: null, why: `${ok.length} of ${minSources} price sources answered` };
  const v = ok.map((q) => q.price).sort((a, b) => a - b);
  const mid = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  const spread = (v[v.length - 1] - v[0]) / mid;
  if (!(spread <= maxSpread)) {
    return { price: null, why: `price sources disagree by ${(spread * 100).toFixed(2)}% (max ${(maxSpread * 100).toFixed(2)}%)` };
  }
  return { price: mid, sources: ok.map((q) => q.source), spread };
}

async function getJson(fetchFn, url, timeoutMs) {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Asks every source once for all `symbols`. Returns { SYMBOL: [{ source, price }] } and the errors seen.
 * fetchFn is injectable for tests (default: the global fetch).
 */
export async function fetchQuotes(symbols, { fetchFn = fetch, timeoutMs = 8000 } = {}) {
  const out = Object.fromEntries(symbols.map((s) => [s, []]));
  const errors = [];
  const ids = symbols.map((s) => GECKO_IDS[s]).filter(Boolean);
  const gecko = ids.length
    ? getJson(fetchFn, `https://api.coingecko.com/api/v3/simple/price?ids=${ids.join(",")}&vs_currencies=usd`, timeoutMs)
        .then((j) => {
          for (const s of symbols) {
            const p = Number(j?.[GECKO_IDS[s]]?.usd);
            if (p > 0) out[s].push({ source: "coingecko", price: p });
          }
        })
        .catch((e) => errors.push(`coingecko: ${e?.message ?? e}`))
    : Promise.resolve();
  const coinbase = symbols.map((s) =>
    getJson(fetchFn, `https://api.coinbase.com/v2/prices/${s}-USD/spot`, timeoutMs)
      .then((j) => {
        const p = Number(j?.data?.amount);
        if (p > 0) out[s].push({ source: "coinbase", price: p });
      })
      .catch((e) => errors.push(`coinbase ${s}: ${e?.message ?? e}`)),
  );
  await Promise.all([gecko, ...coinbase]);
  return { quotes: out, errors };
}
