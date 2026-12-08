// Open orders at the same price are shown as one row (user decision, 8 Dec 2026). On chain they stay separate orders:
// the vault has no call that adds to an order, so the row only adds them up and its Cancel cancels each of them.
// Pure helpers (no DOM, no network), so they can be tested on their own.

/**
 * Groups orders for the table. `rows` in display order; `key(o)` is a string for an order that may share a row with
 * others of the same key, or null for one that always gets its own row. A group takes the place of its first member.
 * Returns an array of groups (arrays of orders, in their display order).
 */
export function groupSamePrice(rows, key) {
  const out = [];
  const at = new Map();
  for (const o of rows) {
    const k = key(o);
    if (k === null || k === undefined) {
      out.push([o]);
      continue;
    }
    const g = at.get(k);
    if (g) g.push(o);
    else {
      const n = [o];
      at.set(k, n);
      out.push(n);
    }
  }
  return out;
}

/** One order-like object for a group: amount_in, filled_in and filled_out added up; the other fields of the first. */
export function mergeOrders(g) {
  const sum = (f) => g.reduce((a, o) => a + BigInt(o[f] || 0), 0n);
  return { ...g[0], amount_in: sum("amount_in"), filled_in: sum("filled_in"), filled_out: sum("filled_out") };
}

/** The # column of a group, short enough for a phone: "#4", or the newest number and how many more ("#7 +1"). */
export function groupLabel(g) {
  return g.length === 1 ? `#${g[0].id}` : `#${g[0].id} +${g.length - 1}`;
}
