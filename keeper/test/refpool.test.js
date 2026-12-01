import { test } from "node:test";
import assert from "node:assert/strict";
import { bestSeen, refPoolSetting } from "../lib.js";

test("the file written by create-ref-pool.sh (REF_POOL, aquarius-concentrated) is understood", () => {
  const env = { REF_POOL: "CAQ2BULFOKLF6676LGFYRZ6RQK2QCCHZOW5K7UJEXZOJ5RGECDUAITGL", VENUE: "aquarius-concentrated", REF_POOL_INDEX: "ed45" };
  assert.deepEqual(refPoolSetting({}, env), { pool: "CAQ2BULFOKLF6676LGFYRZ6RQK2QCCHZOW5K7UJEXZOJ5RGECDUAITGL", venue: "aquarius" });
});

test("POOL still works and the keeper's own settings win", () => {
  assert.deepEqual(refPoolSetting({}, { POOL: "P1", VENUE: "Soroswap" }), { pool: "P1", venue: "soroswap" });
  assert.deepEqual(refPoolSetting({ REF_POOL: "P2", REF_VENUE: "phoenix" }, { POOL: "P1", VENUE: "soroswap" }), { pool: "P2", venue: "phoenix" });
});

test("no setting: no reference pool", () => {
  assert.deepEqual(refPoolSetting(), { pool: "", venue: "" });
});

test("the waiting note shows the best price seen: the venues' in-band estimate when Soroswap has none", () => {
  assert.equal(bestSeen(null, 785_000_000n, 0n), 785_000_000n); // only the reference pool quotes: its price is shown
  assert.equal(bestSeen(800_000_000n, 785_000_000n, 10n), 800_000_000n);
  assert.equal(bestSeen(null, null, 0n), 0n); // nothing in the band: the band note stays
  assert.equal(bestSeen(), 0n);
});
