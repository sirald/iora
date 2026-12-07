// api/access.js and api/beta.js run as they do on Vercel (CommonJS), with no network: tickets are checked over POST
// only, and a beta sign-up needs a real Stellar address.
import { test } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import crypto from "node:crypto";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

// web/package.json says "type": "module", but the functions are CommonJS (they run next to api-deps/package.json).
function load(name) {
  const file = fileURLToPath(new URL(`../api/${name}`, import.meta.url));
  const mod = new Module(file, null);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(readFileSync(file, "utf8"), file, "commonjs");
  return mod.exports;
}
const call = (handler, req) =>
  new Promise((done) => {
    const res = { code: 0, setHeader() {}, status(c) { this.code = c; return this; }, json(j) { done({ code: this.code, ...j }); } };
    handler({ headers: {}, ...req }, res);
  });

const SECRET = "test-secret-for-tickets";
process.env.IORA_ACCESS_SECRET = SECRET;
const ticket = (sub) => {
  const payload = Buffer.from(JSON.stringify({ sub, exp: Date.now() + 60_000 })).toString("base64url");
  return `${payload}.${crypto.createHmac("sha256", SECRET).update(payload).digest("base64url")}`;
};

test("access: a ticket is checked over POST; a GET with ?token= is refused", async () => {
  const access = load("access.js");
  const t = ticket("code");
  assert.deepEqual(await call(access, { method: "POST", body: { token: t } }), { code: 200, ok: true, sub: "code" });
  assert.deepEqual(await call(access, { method: "GET", query: { token: t } }), { code: 405, ok: false });
  assert.deepEqual(await call(access, { method: "POST", body: { token: `${t}x` } }), { code: 200, ok: false });
});

test("beta: a sign-up needs a real Stellar address (checksum), not just 56 letters", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "1:fake";
  process.env.TELEGRAM_CHAT_ID = "1";
  const sent = [];
  globalThis.fetch = async (url, opt) => {
    sent.push(JSON.parse(opt.body));
    return { ok: true };
  };
  const beta = load("beta.js");
  const err = console.error;
  console.error = () => {}; // the Blob store is not there in a test: "beta store: ..." is expected
  try {
    const good = Keypair.random().publicKey();
    const bad = `G${"A".repeat(55)}`; // the right shape, a wrong checksum
    const req = (wallet, ip) => ({ method: "POST", headers: { origin: "https://iorafi.com", "x-forwarded-for": ip }, body: { x: "someone", wallet } });
    assert.equal((await call(beta, req(bad, "198.51.100.1"))).code, 400);
    assert.equal(sent.length, 0);
    assert.equal((await call(beta, req(good, "198.51.100.2"))).code, 200);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, new RegExp(good));
  } finally {
    console.error = err;
  }
});
