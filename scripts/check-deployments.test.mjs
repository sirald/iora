// scripts/check-deployments.mjs: a hash counts only against the record of its own file on its own network.
//   node --test scripts/check-deployments.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareBuild, compareOne, docDrift, markdown, parseManifest } from "./check-deployments.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const h = (c) => c.repeat(64);
const record = {
  networks: {
    testnet: [
      { contract: "Factory", wasm: "iora_factory.wasm", address: "CFACT", sha256: h("a") },
      { contract: "Filler", wasm: "iora_filler.wasm", address: "CFILL", sha256: h("b") },
    ],
    mainnet: [{ contract: "Factory", wasm: "iora_factory.wasm", address: "CMAIN", sha256: h("c") }],
  },
  not_recorded: { "order_vault.wasm": "old design" },
};

test("the manifest's wasm lines", () => {
  const m = parseManifest(`built_at=x\r\nwasm iora_factory.wasm sha256=${h("a")}\nwasm bad sha256=xyz\n`);
  assert.deepEqual([...m], [["iora_factory.wasm", h("a")]]);
});

test("same, differs, not recorded, unknown", () => {
  assert.equal(compareOne("iora_factory.wasm", h("a"), record, "testnet").status, "same");
  const d = compareOne("iora_filler.wasm", h("e"), record, "testnet");
  assert.equal(d.status, "differs");
  assert.deepEqual(d.onChain, [h("b")]);
  assert.equal(compareOne("order_vault.wasm", h("e"), record, "testnet").status, "not recorded");
  assert.equal(compareOne("iora_new.wasm", h("e"), record, "testnet").status, "unknown");
});

test("a hash recorded for another file or another network does not pass (the old whole-document search did)", () => {
  // the filler built to the factory's hash, or to a hash recorded only as "built from this repository": differs
  assert.equal(compareOne("iora_filler.wasm", h("a"), record, "testnet").status, "differs");
  // the mainnet factory hash is not the testnet factory
  assert.equal(compareOne("iora_factory.wasm", h("c"), record, "testnet").status, "differs");
  assert.equal(compareOne("iora_factory.wasm", h("c"), record, "mainnet").status, "same");
});

test("this repository: the record matches the document, and the last recorded build's filler differs", () => {
  const rec = JSON.parse(fs.readFileSync(path.join(root, "docs/deployments.json"), "utf8"));
  const doc = fs.readFileSync(path.join(root, "docs/DEPLOYMENTS.md"), "utf8");
  assert.deepEqual(docDrift(rec, doc), []);
  // the 7 Dec 2026 build (docs/DEPLOYMENTS.md "Built from this repository" column): five same, batch and filler differ
  const built = new Map([
    ["iora_vault.wasm", "d5932d9b33db89a9035abcd80f29e14ca12d724d241fc02263ee81b122e69b1c"],
    ["iora_factory.wasm", "dccbd49e702166fbc831e0b1618655fa316f81942bcc9987f37f2576646844a3"],
    ["iora_mover.wasm", "eb5a34b6faf905a6c3cd26a55796d9d7a3b7b8abd2328ee42dda77b89873ed77"],
    ["iora_usdc_exchange.wasm", "ba2342f5a497309d07a40077b70ac928e7365c4b67ad09204b8c3faa8f0fb840"],
    ["iora_blend_oracle.wasm", "c9f435fb2bcc33676fcf2abc0e59e27217ceb607ca1873aef27390298a712f5a"],
    ["iora_batch.wasm", "e452fb1cf63709fe781272f60f347d3f7f12455988a8919dccd0752a0212400f"],
    ["iora_filler.wasm", "b6a5f0fcedf839e7fe67d143c337e418d9030a684a1c31550b6840895bce22e8"],
    ["order_vault.wasm", "629298cba5f7ed4fab6aa93a070da3c03894983a159aae585637de47f0d34eda"],
  ]);
  const rows = compareBuild(built, rec, "testnet");
  const by = Object.fromEntries(rows.map((r) => [r.wasm, r.status]));
  assert.deepEqual(by, {
    "iora_vault.wasm": "same",
    "iora_factory.wasm": "same",
    "iora_mover.wasm": "same",
    "iora_usdc_exchange.wasm": "same",
    "iora_blend_oracle.wasm": "same",
    "iora_batch.wasm": "differs",
    "iora_filler.wasm": "differs",
    "order_vault.wasm": "not recorded",
  });
  assert.match(markdown(rows, "testnet"), /`iora_filler\.wasm` \| `b6a5f0fc[0-9a-f]+` \| \*\*differs\*\*: on chain `21cf0095/);
});

test("a document missing a record's hash is out of date", () => {
  assert.equal(docDrift(record, `${h("a")} CFACT ${h("c")} CMAIN`).length, 2); // the filler's hash and address
});
