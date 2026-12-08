import { test } from "node:test";
import assert from "node:assert/strict";
import { groupLabel, groupSamePrice, mergeOrders } from "../src/order-groups.js";

const o = (id, limit, open = true, amount = 10n, filled = 0n, out = 0n) => ({ id, limit_price: limit, open, amount_in: amount, filled_in: filled, filled_out: out });
const key = (x) => (x.open ? String(x.limit_price) : null);

test("open orders at the same price share a row; the row sits where its newest order was", () => {
  const rows = [o(5, 100n), o(4, 90n), o(3, 100n), o(2, 100n, false), o(1, 90n)];
  const g = groupSamePrice(rows, key);
  assert.deepEqual(
    g.map((x) => x.map((y) => y.id)),
    [[5, 3], [4, 1], [2]],
  );
});

test("an order without a key always has its own row, even at the same price", () => {
  const rows = [o(3, 100n, false), o(2, 100n, false), o(1, 100n)];
  assert.deepEqual(
    groupSamePrice(rows, key).map((x) => x.map((y) => y.id)),
    [[3], [2], [1]],
  );
});

test("a merged row adds up the amounts and the fills", () => {
  const m = mergeOrders([o(5, 100n, true, 10n, 4n, 2n), o(3, 100n, true, 6n, 1n, 1n)]);
  assert.equal(m.amount_in, 16n);
  assert.equal(m.filled_in, 5n);
  assert.equal(m.filled_out, 3n);
  assert.equal(m.limit_price, 100n);
  assert.equal(m.id, 5);
});

test("the # column of a row", () => {
  assert.equal(groupLabel([o(4, 1n)]), "#4");
  assert.equal(groupLabel([o(7, 1n), o(4, 1n)]), "#7 +1");
  assert.equal(groupLabel([o(9, 1n), o(7, 1n), o(4, 1n)]), "#9 +2");
});
