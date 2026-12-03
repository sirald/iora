// api/feedback.js runs as it does on Vercel (CommonJS), with no network: what reaches Telegram (rating, topic, wallet
// address) and what never does (a wrong address, a secret key).
import { test } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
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

process.env.TELEGRAM_BOT_TOKEN = "1:fake";
process.env.TELEGRAM_CHAT_ID = "1";
// Every Telegram message the function sends, instead of sending it.
function telegram() {
  const sent = [];
  globalThis.fetch = async (url, opt) => {
    sent.push(JSON.parse(opt.body));
    return { ok: true };
  };
  return sent;
}
let ip = 0;
const post = (body) => ({ method: "POST", headers: { origin: "https://iorafi.com", "x-forwarded-for": `198.51.100.${++ip}` }, body });

test("feedback: the rating, the topic and the wallet address reach Telegram", async () => {
  const sent = telegram();
  const feedback = load("feedback.js");
  const wallet = Keypair.random().publicKey();
  const r = await call(feedback, post({ message: "Fills are fast", rating: 4, topic: "bug", wallet, contact: "@someone", page: "/app.html" }));
  assert.equal(r.code, 200);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /^\[Iora\] Feedback · Bug · ★★★★☆ 4\/5\n/);
  assert.match(sent[0].text, new RegExp(`\nWallet: ${wallet}\n`));
  assert.match(sent[0].text, /\nFrom: @someone\n/);
});

test("feedback: no rating, no wallet and an unknown topic fall back to 'no rating', '(not given)' and General", async () => {
  const sent = telegram();
  const feedback = load("feedback.js");
  for (const extra of [{}, { rating: 9, topic: "praise" }, { rating: "x", topic: "__proto__" }]) {
    assert.equal((await call(feedback, post({ message: "Hello there", ...extra }))).code, 200);
  }
  assert.equal(sent.length, 3);
  for (const m of sent) {
    assert.match(m.text, /^\[Iora\] Feedback · General · no rating\n/);
    assert.match(m.text, /\nWallet: \(not given\)\n/);
  }
});

test("feedback: an address with a wrong checksum is refused and nothing is sent", async () => {
  const sent = telegram();
  const feedback = load("feedback.js");
  const r = await call(feedback, post({ message: "Hello there", wallet: `G${"A".repeat(55)}` }));
  assert.equal(r.code, 400);
  assert.equal(r.error, "wallet");
  assert.equal(sent.length, 0);
});

test("feedback: a secret key is never forwarded", async () => {
  const sent = telegram();
  const feedback = load("feedback.js");
  const secret = Keypair.random().secret();
  // In the wallet field: refused, nothing sent.
  const r1 = await call(feedback, post({ message: "Hello there", wallet: secret }));
  assert.equal(r1.code, 400);
  assert.equal(r1.error, "secret");
  assert.equal(sent.length, 0);
  // In the message or the contact: the message is sent with the key cut out.
  const r2 = await call(feedback, post({ message: `my key is ${secret} please help`, contact: secret }));
  assert.equal(r2.code, 200);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].text.includes(secret));
  assert.match(sent[0].text, /my key is \[secret key removed\] please help/);
  assert.match(sent[0].text, /\nFrom: \[secret key removed\]\n/);
});
