// scripts/check-deployments.mjs: a hash counts only against the record of its own file on its own network.
//   node --test scripts/check-deployments.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareBuild, compareOne, docDrift, main, markdown, parseManifest, validateRecord } from "./check-deployments.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const h = (c) => c.repeat(64);
const id = (c) => `C${c.repeat(55)}`;
const record = {
  networks: {
    testnet: [
      { contract: "Factory", wasm: "iora_factory.wasm", address: id("F"), sha256: h("a") },
      { contract: "Filler", wasm: "iora_filler.wasm", address: id("L"), sha256: h("b") },
    ],
    mainnet: [{ contract: "Factory", wasm: "iora_factory.wasm", address: id("M"), sha256: h("c") }],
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

test("this repository: the record matches the document, and the 7 Dec build's batch differs while the filler matches its redeploy", () => {
  const rec = JSON.parse(fs.readFileSync(path.join(root, "docs/deployments.json"), "utf8"));
  const doc = fs.readFileSync(path.join(root, "docs/DEPLOYMENTS.md"), "utf8");
  assert.deepEqual(docDrift(rec, doc), []);
  // the 7 Dec 2026 build (docs/DEPLOYMENTS.md "Built from this repository" column): six same (the filler since its
  // 18 Dec 2026 redeploy from release v0.1.0), the batch differs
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
    "iora_filler.wasm": "same",
    "order_vault.wasm": "not recorded",
  });
  assert.match(markdown(rows, "testnet"), /`iora_batch\.wasm` \| `e452fb1c[0-9a-f]+` \| \*\*differs\*\*: on chain `d66e32d0/);
});

test("a document missing a record's hash is out of date", () => {
  const doc = `| Factory | ${h("a")} ${id("F")} |\n| Factory | ${h("c")} ${id("M")} |`;
  assert.equal(docDrift(record, doc).length, 2); // the filler's hash and address
});

test("the record is valid, and an invalid one stops the check", () => {
  assert.deepEqual(validateRecord(record), []);
  const rec = JSON.parse(fs.readFileSync(path.join(root, "docs/deployments.json"), "utf8"));
  assert.deepEqual(validateRecord(rec), []);
  const bad = {
    networks: {
      testnet: [
        { contract: "Filler", wasm: "iora_filler.wasm", address: id("L"), sha256: h("B") }, // uppercase hash
        { contract: "Filler", wasm: "iora_filler.wasm", address: "CFILL", sha256: h("b") }, // not a contract id
        { contract: "Mover", wasm: "iora_mover.wasm", address: id("V"), sha256: h("d") },
        { contract: "Mover", wasm: "iora_mover.wasm", address: id("V"), sha256: h("e") }, // a second current record
        { contract: "Vault", wasm: "iora_vault.wasm", address: null, sha256: h("f") }, // no address, no deployed_by
        { contract: "Batch", wasm: "iora_batch.wasm", address: id("B"), sha256: h("1"), status: "old" },
      ],
    },
  };
  const errs = validateRecord(bad);
  assert.equal(errs.length, 5, errs.join("\n"));
  const lines = [];
  const code = main(["--record", "r.json", "--manifest", "m.txt"], {
    read: (p) => (p.endsWith("r.json") ? JSON.stringify(bad) : `wasm iora_filler.wasm sha256=${h("b")}`),
    log: (l) => lines.push(l),
    err: (l) => lines.push(l),
  });
  assert.equal(code, 2);
  assert.ok(lines.every((l) => l.startsWith("invalid record:")));
});

test("only current records count: a retired address's hash does not pass", () => {
  const rec = {
    networks: {
      testnet: [
        { contract: "Filler", wasm: "iora_filler.wasm", address: id("O"), sha256: h("b"), status: "retired" },
        { contract: "Filler", wasm: "iora_filler.wasm", address: id("N"), sha256: h("d") },
      ],
    },
  };
  assert.deepEqual(validateRecord(rec), []);
  assert.equal(compareOne("iora_filler.wasm", h("b"), rec, "testnet").status, "differs");
  const same = compareOne("iora_filler.wasm", h("d"), rec, "testnet");
  assert.equal(same.status, "same");
  assert.equal(same.address, id("N"));
  // retired only: no current record of the file
  rec.networks.testnet[1].status = "retired";
  assert.equal(compareOne("iora_filler.wasm", h("d"), rec, "testnet").status, "unknown");
});

test("every current address of a file must run the build: one matching address is not enough", () => {
  const rec = {
    networks: {
      testnet: [
        { contract: "Filler", wasm: "iora_filler.wasm", address: id("A"), sha256: h("d") },
        { contract: "Filler", wasm: "iora_filler.wasm", address: id("B"), sha256: h("b") },
      ],
    },
  };
  const r = compareOne("iora_filler.wasm", h("d"), rec, "testnet");
  assert.equal(r.status, "differs");
  assert.deepEqual(r.mismatched, [{ address: id("B"), sha256: h("b") }]);
  assert.match(markdown([r], "testnet"), new RegExp(`\\*\\*differs\\*\\*: on chain \`${h("b")}\` at \`${id("B")}\``));
});

test("code deployed by another contract is bound to that contract", () => {
  const rec = {
    networks: {
      testnet: [
        { contract: "Factory", wasm: "iora_factory.wasm", address: id("F"), sha256: h("a") },
        { contract: "Vault", wasm: "iora_vault.wasm", address: null, deployed_by: id("F"), sha256: h("d") },
      ],
    },
  };
  assert.deepEqual(validateRecord(rec), []);
  assert.equal(compareOne("iora_vault.wasm", h("d"), rec, "testnet").address, `deployed by ${id("F")}`);
  rec.networks.testnet[1].deployed_by = id("X"); // not a current address
  assert.equal(validateRecord(rec).length, 1);
});

test("the document must show a hash in its own contract's row, not anywhere", () => {
  // the filler's hash sits in the factory's row: does not count
  const doc = `| Factory | ${h("a")} ${id("F")} ${h("b")} |\n| Filler | ${id("L")} |\n| Factory | ${h("c")} ${id("M")} |`;
  const drift = docDrift(record, doc);
  assert.equal(drift.length, 1);
  assert.match(drift[0], /Filler: hash/);
  // outside a table: does not count either
  assert.equal(docDrift(record, `${doc}\nFiller ${h("b")}`).length, 1);
  assert.equal(docDrift(record, `${doc}\n| Filler (version 3) | ${h("b")} |`).length, 0);
});

test("recording a redeploy: the old address is retired, the new one current, and a rollback swaps them back", async () => {
  const { recordDeployment } = await import("./record-deployment.mjs");
  const rec = JSON.parse(fs.readFileSync(path.join(root, "docs/deployments.json"), "utf8"));
  // the filler that is current in this repository's record (it changes with each redeploy)
  const cur = rec.networks.testnet.find((r) => r.wasm === "iora_filler.wasm" && r.status !== "retired");
  const OLD = cur.address;
  const NEW = id("N");
  const built = h("e");
  const after = recordDeployment(rec, { network: "testnet", wasm: "iora_filler.wasm", address: NEW, sha256: built, source_commit: "abc", deployed: "2026-12-19", replaces: OLD });
  assert.deepEqual(validateRecord(after), []);
  assert.equal(compareOne("iora_filler.wasm", built, after, "testnet").status, "same");
  assert.equal(compareOne("iora_filler.wasm", cur.sha256, after, "testnet").status, "differs");
  const old = after.networks.testnet.find((r) => r.address === OLD);
  assert.equal(old.status, "retired");
  assert.equal(old.replaced_by, NEW);
  // the original is untouched
  assert.notEqual(rec.networks.testnet.find((r) => r.address === OLD).status, "retired");
  // rollback: the old address is current again with its recorded hash
  const back = recordDeployment(after, { network: "testnet", wasm: "iora_filler.wasm", address: OLD, sha256: old.sha256, deployed: "2026-12-20", replaces: NEW });
  assert.equal(compareOne("iora_filler.wasm", old.sha256, back, "testnet").status, "same");
  assert.equal(back.networks.testnet.find((r) => r.address === NEW).status, "retired");
  // wrong arguments write nothing
  assert.throws(() => recordDeployment(rec, { network: "testnet", wasm: "iora_filler.wasm", address: NEW, sha256: built, deployed: "x", replaces: id("Z") }), /no iora_filler.wasm record/);
  assert.throws(() => recordDeployment(rec, { network: "testnet", wasm: "iora_filler.wasm", address: "CBAD", sha256: built, deployed: "x", replaces: OLD }), /not a valid record/);
  assert.throws(() => recordDeployment(rec, { network: "testnet", wasm: "iora_filler.wasm", address: OLD, sha256: built, deployed: "x" }), /is recorded with/);
});
