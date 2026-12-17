// The two notes every order summary carries (src/sign-notes.js) are the ones docs/INCIDENT-RESPONSE.md shows.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { LIMIT_NOTE, PAUSE_NOTE, SIGN_NOTES, withSignNotes } from "../src/sign-notes.js";

test("every order summary ends with the limit note and the pause note", () => {
  const items = withSignNotes(["What the order does."]);
  assert.equal(items.length, 3);
  assert.equal(items[0], "What the order does.");
  assert.ok(items[1].includes(LIMIT_NOTE) && items[2].includes(PAUSE_NOTE));
  assert.match(LIMIT_NOTE, /not the best price on the market/);
  assert.match(PAUSE_NOTE, /new vaults and new orders are blocked, but orders already open can still fill/);
});

const doc = new URL("../../docs/INCIDENT-RESPONSE.md", import.meta.url);
test("the incident response document says the same", { skip: !fs.existsSync(doc) && "no docs/ next to web/ in this checkout" }, () => {
  const text = fs.readFileSync(doc, "utf8");
  for (const n of SIGN_NOTES) assert.ok(text.includes(n), `docs/INCIDENT-RESPONSE.md does not say: ${n}`);
});
