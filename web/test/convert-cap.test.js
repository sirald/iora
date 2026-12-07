// api/convert.js end to end, with a fake Blob store and a fake Horizon (no network, no real key): a wallet can never
// be paid more than its cap, even when it sends many requests at once, and a claim whose count did not land is
// counted on its retry before it is paid.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import crypto from "node:crypto";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as sdk from "@stellar/stellar-sdk";

const require = createRequire(import.meta.url);
const OLD = "GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56";
const CIRCLE = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const WALLET = sdk.Keypair.random().publicKey();
const FAUCET = sdk.Keypair.random(); // generated for this test only
const TESTNET = "Test SDF Network ; September 2015";

// ---- fake private Blob store: etag compare-and-swap, and a short wait on every call so requests interleave ----
const store = new Map(); // path -> { text, etag }
let etags = 0;
const tick = () => new Promise((r) => setTimeout(r, 2));
class BlobNotFoundError extends Error {
  name = "BlobNotFoundError";
}
class BlobPreconditionFailedError extends Error {
  name = "BlobPreconditionFailedError";
}
const fakeBlob = {
  async get(path) {
    await tick();
    const r = store.get(path);
    if (!r) throw new BlobNotFoundError();
    return { statusCode: 200, stream: new Blob([r.text]).stream(), blob: { etag: r.etag } };
  },
  async put(path, text, opt = {}) {
    await tick();
    const cur = store.get(path);
    if (cur && !opt.allowOverwrite) throw new BlobPreconditionFailedError();
    if (opt.ifMatch && (!cur || cur.etag !== opt.ifMatch)) throw new BlobPreconditionFailedError();
    const etag = `e${++etags}`;
    store.set(path, { text: String(text), etag });
    return { etag };
  },
  async del(path) {
    store.delete(path);
  },
};
const FAKE_BLOB = "/fake/@vercel/blob.js";
const fake = new Module(FAKE_BLOB);
fake.filename = FAKE_BLOB;
fake.loaded = true;
fake.exports = fakeBlob;
require.cache[FAKE_BLOB] = fake;
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === "@vercel/blob" ? FAKE_BLOB : resolve.call(this, request, ...rest);
};

// ---- fake Horizon: the burns this test made, and the payments the function sends ----
const burns = new Map(); // burn hash -> amount
const paid = [];
const body = (o) => ({ status: 200, ok: true, json: async () => o });
globalThis.fetch = async (url) => {
  const u = new URL(url);
  if (u.pathname === "/") return body({ network_passphrase: TESTNET });
  let m = /^\/transactions\/([0-9a-f]{64})$/.exec(u.pathname);
  if (m && burns.has(m[1])) return body({ successful: true, source_account: WALLET, created_at: new Date().toISOString() });
  m = /^\/transactions\/([0-9a-f]{64})\/operations$/.exec(u.pathname);
  if (m && burns.has(m[1]))
    return body({ _embedded: { records: [{ type: "payment", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: OLD, from: WALLET, to: OLD, amount: burns.get(m[1]) }] } });
  return { status: 404, ok: false, json: async () => ({}) };
};
sdk.Horizon.Server.prototype.loadAccount = async function (id) {
  const usdc = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: CIRCLE, limit: "922337203685.4775807", is_authorized: true };
  const balances = [{ asset_type: "native", balance: "10000.0000000" }, { ...usdc, balance: id === FAUCET.publicKey() ? "1000000.0000000" : "0.0000000" }];
  return Object.assign(new sdk.Account(id, "100"), { balances });
};
sdk.Horizon.Server.prototype.submitTransaction = async function (tx) {
  for (const op of tx.operations) paid.push(Number(op.amount));
  return { hash: Buffer.from(tx.hash()).toString("hex") };
};

process.env.FAUCET_SECRET = FAUCET.secret();
process.env.FAUCET_REQUIRE_ACCESS = "0";
delete process.env.CONVERT_MAX_PER_WALLET; // the default cap: 5000
// web/package.json says "type": "module", but the functions are CommonJS: Vercel runs them next to
// api-deps/package.json (see scripts/deploy-web.sh). So the file is compiled as CommonJS here, as it runs there.
const file = fileURLToPath(new URL("../api/convert.js", import.meta.url));
const mod = new Module(file, null);
mod.filename = file;
mod.paths = Module._nodeModulePaths(path.dirname(file));
mod._compile(readFileSync(file, "utf8"), file, "commonjs");
const handler = mod.exports;

const call = (hash) =>
  new Promise((done) => {
    const res = { code: 0, setHeader() {}, status(c) { this.code = c; return this; }, json(j) { done({ code: this.code, ...j }); } };
    handler({ method: "POST", headers: { origin: "https://iorafi.com" }, body: { address: WALLET, hash } }, res);
  });
const burn = (amount) => {
  const h = crypto.randomBytes(32).toString("hex");
  burns.set(h, amount);
  return h;
};
const total = () => {
  const r = store.get(`convert/wallet/${WALLET}.json`);
  return r ? Number(JSON.parse(r.text).total) / 1e7 : 0;
};
const sum = () => paid.reduce((a, b) => a + b, 0);
const quiet = (fn) => async () => {
  const err = console.error;
  console.error = () => {};
  try {
    await fn();
  } finally {
    console.error = err;
  }
};

beforeEach(() => {
  store.clear();
  burns.clear();
  paid.length = 0;
});

test("one burn is paid once, and a retry returns the same payment", async () => {
  const h = burn("100");
  const a = await call(h);
  assert.equal(a.code, 200);
  assert.equal(a.amount, "100");
  const b = await call(h);
  assert.equal(b.again, true);
  assert.equal(b.hash, a.hash);
  assert.equal(sum(), 100);
  assert.equal(total(), 100);
});

test(
  "many burns sent at once never pay one wallet more than its cap (each burn is the whole cap)",
  quiet(async () => {
    const hashes = Array.from({ length: 6 }, () => burn("5000"));
    const first = await Promise.all(hashes.map(call));
    assert.equal(first.filter((r) => r.ok).length, 1);
    // The ones that lost the race are refused by the cap when they come back; none of them is paid.
    for (const [i, r] of first.entries()) {
      if (r.ok) continue;
      const again = await call(hashes[i]);
      assert.equal(again.ok, false);
      assert.equal(again.error, "wallet_cap");
    }
    assert.equal(sum(), 5000);
    assert.equal(total(), 5000);
  }),
);

test(
  "burns that fit under the cap together are all paid, each counted once",
  quiet(async () => {
    const hashes = Array.from({ length: 4 }, () => burn("1000"));
    const first = await Promise.all(hashes.map(call));
    for (const [i, r] of first.entries()) {
      let got = r;
      for (let k = 0; !got.ok && k < 8; k++) got = await call(hashes[i]);
      assert.equal(got.ok, true);
    }
    assert.equal(sum(), 4000);
    assert.equal(total(), 4000);
  }),
);

test("a claim left behind without its count (an earlier version, or a stopped function) is counted before it is paid", async () => {
  const h = burn("700");
  store.set(`convert/hash/${h}.json`, { text: JSON.stringify({ status: "claimed", address: WALLET, amount: "700", at: Date.now() }), etag: "old" });
  const r = await call(h);
  assert.equal(r.ok, true);
  assert.equal(total(), 700);
  // Over the cap, such a claim is not paid at all.
  store.set(`convert/wallet/${WALLET}.json`, { text: JSON.stringify({ total: String(4900n * 10_000_000n) }), etag: "w" });
  const h2 = burn("700");
  store.set(`convert/hash/${h2}.json`, { text: JSON.stringify({ status: "claimed", address: WALLET, amount: "700", at: Date.now() }), etag: "old2" });
  const r2 = await call(h2);
  assert.equal(r2.error, "wallet_cap");
  assert.equal(sum(), 700);
});

test("a counted claim whose payment was never built is paid without counting it twice", async () => {
  const h = burn("300");
  store.set(`convert/hash/${h}.json`, { text: JSON.stringify({ status: "claimed", address: WALLET, amount: "300", at: Date.now(), counted: true }), etag: "c" });
  store.set(`convert/wallet/${WALLET}.json`, { text: JSON.stringify({ total: String(300n * 10_000_000n) }), etag: "w" });
  const r = await call(h);
  assert.equal(r.ok, true);
  assert.equal(sum(), 300);
  assert.equal(total(), 300);
});
