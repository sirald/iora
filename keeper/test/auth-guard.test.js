// The keeper signs for its own transaction and nothing else. A simulation (from a lying RPC server, or of a hostile
// contract the keeper was made to call) can hand back authorization entries with source-account credentials, for
// example XLM.transfer(keeper -> attacker): the transaction's signature alone would authorize them. keeper.js's real
// write() and submit() run here in a sandbox with stubbed network calls; nothing leaves the machine and the key is a
// random one made for the test.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Account, Address, Contract, Keypair, Networks, SorobanDataBuilder, TransactionBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import * as lib from "../lib.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "..", "keeper.js"), "utf8").replace(/\r\n/g, "\n");
/** The source of one top-level function of keeper.js (from its first line to the closing brace at column 0). */
function fnSource(head) {
  const start = src.indexOf(head);
  assert.ok(start >= 0, `keeper.js has ${head}`);
  return src.slice(start, src.indexOf("\n}\n", start) + 2);
}

const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const VAULT = "CAQ2BULFOKLF6676LGFYRZ6RQK2QCCHZOW5K7UJEXZOJ5RGECDUAITGL"; // any contract: the RPC calls it a vault
const kp = Keypair.random();
const attacker = Keypair.random().publicKey();
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });

function executeTx() {
  return new TransactionBuilder(new Account(kp.publicKey(), "1000"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(VAULT).call("execute", new Address(kp.publicKey()).toScVal(), nativeToScVal(0, { type: "u32" }), i128(1_000_000), xdr.ScVal.scvVoid()))
    .setTimeout(120)
    .build();
}
/** A simulation answer as server.simulateTransaction resolves it; `theft`: with a transfer out of the keeper's account. */
function simulation(theft, resourceFee = 80_000) {
  const auth = theft
    ? [
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              new xdr.InvokeContractArgs({
                contractAddress: new Address(XLM).toScAddress(),
                functionName: "transfer",
                args: [new Address(kp.publicKey()).toScVal(), new Address(attacker).toScVal(), i128(1_000_000_000_000n)],
              }),
            ),
            subInvocations: [],
          }),
        }).toXDR("base64"),
      ]
    : [];
  const data = new SorobanDataBuilder().setResources(5_000_000, 20_000, 2_000).setResourceFee(resourceFee).build();
  return rpc.parseRawSimulation({
    latestLedger: 123456,
    minResourceFee: String(resourceFee),
    transactionData: data.toXDR("base64"),
    results: [{ auth, xdr: i128(1_500_000).toXDR("base64") }],
    cost: { cpuInsns: "0", memBytes: "0" },
  });
}

/** keeper.js's write() and submit() with everything around them stubbed; `sim` is what the "RPC" answers. */
function sandbox(sim) {
  const sent = [];
  const ctx = vm.createContext({
    ...lib,
    rpc,
    kp,
    signers: [{ kp }],
    freeSigner: () => ({ kp }),
    serialized: (fn, s) => fn(s.kp),
    feeBudget: new lib.FeeBudget({ perHour: 50e7, perRound: 5e7 }),
    budgetHit() {},
    liveTx: async () => executeTx(),
    server: { simulateTransaction: async () => sim },
    padSim: (s) => s,
    errCode: () => null,
    fillTraceCtx: { getStore: () => undefined },
    usedSeq: new Map(),
    readMemo: new Map(),
    log() {},
    fmt: (n) => String(n),
    scValToNative: () => null,
    MAX_FEE_STROOPS: 2e7,
    MAX_TTL_FEE_STROOPS: 10e7,
    MAX_FEE_XLM: 2,
    MAX_TTL_FEE_XLM: 10,
    sendAndFollow: async (tx, hash) => {
      sent.push({ hash, signatures: tx.signatures.length });
      return { ok: true, hash, charged: 100 };
    },
  });
  vm.runInContext(`${fnSource("async function submit(")}\n${fnSource("function write(")}`, ctx);
  return { ctx, sent };
}

describe("the keeper never signs authorization entries", () => {
  test("a fill whose simulation asks the keeper to authorize a transfer is not sent", async () => {
    const { ctx, sent } = sandbox(simulation(true));
    const r = await vm.runInContext(`write("${VAULT}", "execute", [], true)`, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.authAsked, true);
    assert.match(r.error, /authorize 1 call/);
    assert.equal(sent.length, 0, "nothing was sent");
  });

  test("the same fill without authorization entries is sent, signed once by the keeper", async () => {
    const { ctx, sent } = sandbox(simulation(false));
    const r = await vm.runInContext(`write("${VAULT}", "execute", [], true)`, ctx);
    assert.equal(r.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].signatures, 1);
  });

  test("submit() refuses, unsigned, a transaction that already carries authorization entries", async () => {
    const { ctx, sent } = sandbox(simulation(false));
    const tx = rpc.assembleTransaction(executeTx(), simulation(true)).build();
    assert.equal(lib.opsWithAuth(tx.operations), 1); // the SDK puts the simulation's entries into the operation
    ctx.theTx = tx;
    const r = await vm.runInContext("submit(theTx)", ctx);
    assert.equal(r.ok, false);
    assert.equal(r.authAsked, true);
    assert.equal(tx.signatures.length, 0, "not signed");
    assert.equal(sent.length, 0);
  });
});

describe("the fee budget when the outcome is unknown", () => {
  test("a transaction the RPC never shows on chain counts at its maximum fee, not at 0", async () => {
    const ctx = vm.createContext({
      ...lib,
      RPC_SEND_ALL: false,
      TX_TIMEOUT_SEC: -14.8, // the follow-up ends after about 0.2 s
      TX_POLL_MS: 20,
      ledgerWatch: { seq: 1 },
      ledgerStreamUp: () => false,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
      fillTraceCtx: { getStore: () => undefined },
      get: (o, k) => (o != null && typeof o[k] === "function" ? o[k]() : o?.[k]),
      scValToNative: () => null,
      // a server that takes the transaction and then never finds it (lying, or not seeing it)
      server: { sendTransaction: async () => ({ status: "PENDING", hash: "h" }), getTransaction: async () => ({ status: "NOT_FOUND" }) },
      Date,
    });
    vm.runInContext(`${fnSource("function chainResult(")}\n${fnSource("async function lookupTx(")}\n${fnSource("async function sendAndFollow(")}`, ctx);
    const r = await vm.runInContext("sendAndFollow({}, 'h', 20000000)", ctx);
    assert.equal(r.ok, false);
    assert.equal(r.charged, 20_000_000);
    const budget = new lib.FeeBudget({ perHour: 50e7 });
    budget.settle(budget.reserve(20_000_000), r.charged);
    assert.equal(budget.spentLastHour(), 20_000_000);
  });
});

describe("pure helpers", () => {
  test("authAsked and opsWithAuth", () => {
    assert.equal(lib.authAsked(undefined), null);
    assert.equal(lib.authAsked([]), null);
    assert.match(lib.authAsked(["a", "b"]), /2 calls/);
    assert.equal(lib.opsWithAuth(undefined), 0);
    assert.equal(lib.opsWithAuth([{ type: "invokeHostFunction", auth: [] }, { type: "extendFootprintTtl" }]), 0);
    assert.equal(lib.opsWithAuth([{ type: "invokeHostFunction", auth: [{}] }, { type: "payment", auth: [{}] }]), 1);
  });

  test("a fee setting that is not a number keeps its default instead of switching the cap off", () => {
    assert.deepEqual(lib.xlmSetting(undefined, 2), { value: 2, bad: false });
    assert.deepEqual(lib.xlmSetting("", 2), { value: 2, bad: false });
    assert.deepEqual(lib.xlmSetting(" 1.5 ", 2), { value: 1.5, bad: false });
    assert.deepEqual(lib.xlmSetting("0", 2), { value: 0, bad: false }); // written as 0: off, on purpose
    for (const typo of ["2 XLM", "two", "-1", "NaN", "1e999"]) assert.deepEqual(lib.xlmSetting(typo, 2), { value: 2, bad: true }, typo);
  });
});

describe("fee caps", () => {
  // 7 Dec 2026: a factory's extend_ttl cost 8.6 XLM and went through write() with the normal 2 XLM cap, so three
  // factories failed every TTL round. TTL upkeep is held to MAX_TTL_FEE_XLM (10 here) instead.
  test("a call costing more than MAX_FEE_XLM is not sent", async () => {
    const { ctx, sent } = sandbox(simulation(false, 50_000_000));
    const r = await vm.runInContext(`write("${VAULT}", "extend_ttl", [])`, ctx);
    assert.equal(r.ok, false);
    assert.equal(r.feeCap, true);
    assert.match(r.error, /MAX_FEE_XLM=2/);
    assert.equal(sent.length, 0);
  });

  test("the same call as TTL upkeep is sent under MAX_TTL_FEE_XLM", async () => {
    const { ctx, sent } = sandbox(simulation(false, 50_000_000));
    const r = await vm.runInContext(`write("${VAULT}", "extend_ttl", [], false, { ttl: true })`, ctx);
    assert.equal(r.ok, true);
    assert.equal(sent.length, 1);
  });

  test("TTL upkeep above MAX_TTL_FEE_XLM is still not sent", async () => {
    const { ctx, sent } = sandbox(simulation(false, 150_000_000));
    const r = await vm.runInContext(`write("${VAULT}", "extend_ttl", [], false, { ttl: true })`, ctx);
    assert.equal(r.feeCap, true);
    assert.match(r.error, /MAX_TTL_FEE_XLM=10/);
    assert.equal(sent.length, 0);
  });
});

describe("fee budget: TTL upkeep and the round", () => {
  test("round=false skips the per-round budget and is not counted in the round; the hourly budget still holds", () => {
    const b = new lib.FeeBudget({ perHour: 20e7, perRound: 5e7 });
    assert.equal(b.blockReason(8e7), "per-round fee budget");
    assert.equal(b.blockReason(8e7, Date.now(), { round: false }), null);
    const id = b.reserve(8e7, Date.now(), { round: false });
    assert.equal(b.round, 0, "a fill round is not charged for TTL upkeep");
    b.settle(id, 6e7);
    assert.equal(b.round, 0);
    assert.equal(b.spentLastHour(), 6e7);
    assert.equal(b.blockReason(15e7, Date.now(), { round: false }), "hourly fee budget");
  });
});
