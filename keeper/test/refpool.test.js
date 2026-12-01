import { test } from "node:test";
import assert from "node:assert/strict";
import { refPoolSetting } from "../lib.js";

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
