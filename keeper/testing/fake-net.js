// A fake Stellar network for the keeper's end-to-end tests: a JSON-RPC server (getLatestLedger, getEvents,
// simulateTransaction, getLedgerEntries, getFeeStats) and a Horizon /ledgers server-sent-events stream, both on
// 127.0.0.1 only. Ledgers advance on a timer. Nothing leaves the machine.
import http from "node:http";
import crypto from "node:crypto";
import { Address, Keypair, SorobanDataBuilder, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

export const FAKE_PASSPHRASE = "Iora fake network for tests ; 2026";

/**
 * opts: ledgerMs (time between ledgers), rpcLagLedgers (the RPC is this many ledgers behind Horizon),
 * streamDropAfter (Horizon ends each stream after this many ledgers; 0 = never), stream (false = no Horizon).
 */
// vaults: how many (empty) vaults the factory lists (< 50: one page); secondRpc: "hang" adds a second RPC server that
// takes requests and never answers (a stuck fallback such as a slow public RPC).
// latencyMs: how long the main RPC takes to answer. streamDelayMs: Horizon announces each ledger this long after the
// RPC has it (the RPC can then be first).
// chained: a version 9 factory (buckets as chains) instead: { buckets (non-empty ones, of 256), len (each bucket's
// length in `heads`), slowAfter (bucket reads after this many answer only after slowMs) }. Its `bucket` pages are empty,
// so it lists no vaults; it is there for the TTL job list (the 2026-11-27 stall: 228 bucket reads in a row).
// market: one (legacy, USDC -> XLM) vault with open orders that fill, for the standby keeper's tests:
// { vault, usdc, xlm, rate (XLM out per USDC in), orders: [{ amount, limit }], takenAfterLooks }. The factory lists the
// vault first; any contract quotes `router_get_amounts_out` at `rate`; every account exists (getLedgerEntries);
// sendTransaction answers PENDING and the fill is written on the next ledger (getTransaction: SUCCESS, or FAILED when
// the order no longer allows it). takenAfterLooks: after that many `execute` simulations of an order, someone else
// fills it (it closes). state.orders: the orders now; state.sent: every transaction sent { hash, fn, ledger, source }.
// sendLost: the first that many transactions sent get in as usual, but their answer is lost (the RPC answers HTTP
// 503): the keeper must look them up by their hash before it sends again.
export async function startFakeNet({ ledgerMs = 400, rpcLagLedgers = 0, streamDropAfter = 0, stream = true, vaults = 0, secondRpc = null, latencyMs = 0, streamDelayMs = 0, chained = null, market = null } = {}) {
  const vaultIds = Array.from({ length: vaults }, () => StrKey.encodeContract(crypto.randomBytes(32)));
  if (market) vaultIds.unshift(market.vault);
  // hang: the RPC takes requests but never answers; tooMany: the RPC answers HTTP 429 (with Retry-After: 1)
  const state = { ledger: 1000, calls: {}, streamConnections: 0, streamClients: new Set(), events: [], hang: false, tooMany: false, bucketReads: 0, orders: [], sent: [] };
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 3600);
  if (market) {
    state.orders = market.orders.map((o) => ({ amount_in: BigInt(o.amount), filled_in: 0n, limit_price: BigInt(o.limit), status: "Open", looks: 0 }));
  }
  const txs = new Map(); // hash -> { ledger, envelope, ok, value }: transactions sent, written on the ledger after
  let sendLost = market ? Number(market.sendLost) || 0 : 0; // see `market`
  const seqs = new Map(); // account key (base64) -> its sequence number
  const lastOwner = chained ? Array.from({ length: chained.buckets }, () => StrKey.encodeEd25519PublicKey(crypto.randomBytes(32))) : [];
  const u32 = (n) => xdr.ScVal.scvU32(n);
  const entry = (k, v) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
  const count = (m) => (state.calls[m] = (state.calls[m] || 0) + 1);
  const rpcLedger = () => state.ledger - rpcLagLedgers;

  const tick = setInterval(() => {
    state.ledger++;
    const seq = state.ledger;
    const closedAt = new Date().toISOString();
    const announce = () => {
      for (const c of [...state.streamClients]) {
        c.res.write(`id: ${seq}-0\ndata: {"sequence": ${seq}, "closed_at": "${closedAt}"}\n\n`);
        c.sent++;
        if (streamDropAfter && c.sent >= streamDropAfter) {
          state.streamClients.delete(c);
          c.res.end();
        }
      }
    };
    if (streamDelayMs > 0) setTimeout(announce, streamDelayMs);
    else announce();
  }, ledgerMs);

  const emptyData = new SorobanDataBuilder().build().toXDR("base64");
  const ok = (id, result) => JSON.stringify({ jsonrpc: "2.0", id, result });
  const fail = (id, message) => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32600, message } });

  // ----- the market's vault (see `market`) -----
  const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
  const orderVal = (o) =>
    xdr.ScVal.scvMap([
      entry("amount_in", i128(o.amount_in)),
      entry("expiry", nativeToScVal(expiry, { type: "u64" })),
      entry("filled_in", i128(o.filled_in)),
      entry("limit_price", i128(o.limit_price)),
      entry("max_impact_bps", u32(10_000)),
      entry("min_fill", i128(o.amount_in)),
      entry("status", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(o.status)])),
      entry("trigger_price", i128(0n)),
    ]);
  /** The contract error a fill of `amount` of order `id` meets now (0: none). */
  const fillCheck = (id, amount) => {
    const o = state.orders[id];
    if (!o) return 3;
    if (o.status !== "Open") return 4;
    if (amount > o.amount_in - o.filled_in) return 7;
    return 0;
  };
  /** The parts of a contract call: { contract, fn, args }, or null. */
  function callOf(tx) {
    try {
      // XDR fields are properties in SDK 17 and functions in older versions
      const get = (o, k) => (typeof o[k] === "function" ? o[k]() : o[k]);
      const inv = get(tx.operations[0].func, "invokeContract");
      return { contract: Address.fromScAddress(get(inv, "contractAddress")).toString(), fn: String(get(inv, "functionName")), args: get(inv, "args") || [] };
    } catch {
      return null;
    }
  }
  function sendTx(id, params) {
    const tx = TransactionBuilder.fromXDR(params.transaction, FAKE_PASSPHRASE);
    const hash = Buffer.from(tx.hash()).toString("hex"); // hash() is a Uint8Array in SDK 17: hex like the real RPC
    const c = callOf(tx) || { fn: "?", args: [] };
    state.sent.push({ hash, fn: c.fn, ledger: state.ledger, source: tx.source });
    seqs.set(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(tx.source).xdrPublicKey() })).toXDR("base64"), BigInt(tx.sequence));
    // written on the next ledger: a fill that the order still allows goes through
    let value = 0n;
    let okTx = false;
    if (market && c.contract === market.vault && c.fn === "execute") {
      const oid = Number(scValToNative(c.args[0]));
      const amount = BigInt(scValToNative(c.args[1]));
      if (!fillCheck(oid, amount)) {
        const o = state.orders[oid];
        o.filled_in += amount;
        if (o.filled_in >= o.amount_in) o.status = "Filled";
        value = amount * BigInt(market.rate);
        okTx = true;
      }
    }
    txs.set(hash, { ledger: state.ledger + 1, envelope: params.transaction, ok: okTx, value });
    return ok(id, { status: "PENDING", hash, latestLedger: rpcLedger(), latestLedgerCloseTime: String(Math.floor(Date.now() / 1000)) });
  }
  function getTx(id, params) {
    const t = txs.get(params && params.hash);
    const head = { latestLedger: rpcLedger(), latestLedgerCloseTime: String(Math.floor(Date.now() / 1000)), oldestLedger: 1, oldestLedgerCloseTime: "0" };
    if (!t || rpcLedger() < t.ledger) return ok(id, { status: "NOT_FOUND", ...head });
    const opRes = xdr.OperationResult.opInner(
      xdr.OperationResultTr.invokeHostFunction(
        t.ok ? xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(Buffer.alloc(32)) : xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped(),
      ),
    );
    const result = new xdr.TransactionResult({
      feeCharged: 1234n,
      result: t.ok ? xdr.TransactionResultResult.txSuccess([opRes]) : xdr.TransactionResultResult.txFailed([opRes]),
      ext: xdr.TransactionResultExt.v0(),
    });
    const meta = xdr.TransactionMeta.v3(
      new xdr.TransactionMetaV3({
        ext: xdr.ExtensionPoint.v0(),
        txChangesBefore: [],
        operations: [],
        txChangesAfter: [],
        sorobanMeta: t.ok ? new xdr.SorobanTransactionMeta({ ext: xdr.SorobanTransactionMetaExt.v0(), events: [], returnValue: i128(t.value), diagnosticEvents: [] }) : null,
      }),
    );
    return ok(id, {
      status: t.ok ? "SUCCESS" : "FAILED",
      ...head,
      ledger: t.ledger,
      createdAt: String(Math.floor(Date.now() / 1000)),
      applicationOrder: 1,
      feeBump: false,
      envelopeXdr: t.envelope,
      resultXdr: result.toXDR("base64"),
      resultMetaXdr: meta.toXDR("base64"),
    });
  }
  /** Every account asked for exists, with the sequence number of its last transaction sent here. */
  function ledgerEntries(id, params) {
    const entries = [];
    for (const k of (market && params && params.keys) || []) {
      const key = xdr.LedgerKey.fromXdr(k, "base64");
      if (key.type !== "account") continue;
      const acc = new xdr.AccountEntry({
        accountId: key.value.accountId,
        balance: 1_000_000_000n,
        seqNum: seqs.get(k) ?? 4_294_967_296_000n,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: Buffer.from([1, 0, 0, 0]),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      });
      entries.push({ key: k, xdr: xdr.LedgerEntryData.account(acc).toXDR("base64"), lastModifiedLedgerSeq: rpcLedger() });
    }
    return ok(id, { entries, latestLedger: rpcLedger() });
  }

  function simulate(id, params) {
    let fn = "?";
    let args = [];
    let contract = null;
    try {
      const c = callOf(TransactionBuilder.fromXDR(params.transaction, FAKE_PASSPHRASE));
      if (c) ({ fn, args, contract } = c);
    } catch {}
    count(`simulate:${fn}`);
    const base = { latestLedger: rpcLedger(), minResourceFee: "100", transactionData: emptyData };
    const answer = (v) => ok(id, { ...base, results: [{ auth: [], xdr: v.toXDR("base64") }] });
    if (market && fn === "router_get_amounts_out") {
      const amount = BigInt(scValToNative(args[0]));
      return answer(xdr.ScVal.scvVec([i128(amount), i128(amount * BigInt(market.rate))]));
    }
    if (market && contract === market.vault) {
      if (fn === "get_config") return answer(xdr.ScVal.scvMap([entry("usdc", new Address(market.usdc).toScVal()), entry("xlm", new Address(market.xlm).toScVal())]));
      if (fn === "get_order") {
        const o = state.orders[Number(scValToNative(args[0]))];
        return o ? answer(orderVal(o)) : ok(id, { latestLedger: rpcLedger(), error: "HostError: Error(Contract, #3)" });
      }
      if (fn === "execute") {
        const oid = Number(scValToNative(args[0]));
        const amount = BigInt(scValToNative(args[1]));
        const code = fillCheck(oid, amount);
        const o = state.orders[oid];
        if (o && ++o.looks === market.takenAfterLooks) {
          o.filled_in = o.amount_in; // someone else fills it right after this look
          o.status = "Filled";
        }
        return code ? ok(id, { latestLedger: rpcLedger(), error: `HostError: Error(Contract, #${code})` }) : answer(i128(amount * BigInt(market.rate)));
      }
    }
    if (chained) {
      if (fn === "bucket_count") return answer(u32(256));
      if (fn === "vault_count") return answer(u32(0));
      if (fn === "heads") {
        const start = Number(scValToNative(args[0]));
        const limit = Number(scValToNative(args[1]));
        const list = [];
        for (let i = start; i < Math.min(start + limit, chained.buckets); i++) {
          list.push(xdr.ScVal.scvMap([entry("index", u32(i)), entry("last", new Address(lastOwner[i]).toScVal()), entry("len", u32(chained.len))]));
        }
        return answer(xdr.ScVal.scvVec(list));
      }
      if (fn === "bucket") {
        state.bucketReads++;
        const out = answer(xdr.ScVal.scvVec([]));
        return state.bucketReads > (chained.slowAfter ?? Infinity) ? { slowMs: chained.slowMs || 0, out } : out;
      }
    }
    // the factory lists no vaults; every other read is a contract error (a simulation error, not an RPC error)
    if (fn === "vaults") {
      const list = xdr.ScVal.scvVec(vaultIds.map((v) => new Address(v).toScVal()));
      return ok(id, { ...base, results: [{ auth: [], xdr: list.toXDR("base64") }] });
    }
    // a vault with no orders: order 0 is "not found" (contract error #3)
    if (fn === "get_order") return ok(id, { latestLedger: rpcLedger(), error: "HostError: Error(Contract, #3)" });
    return ok(id, { latestLedger: rpcLedger(), error: "HostError: Error(Contract, #1)" });
  }

  const rpcServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const { id, method, params } = msg;
      count(method);
      if (state.hang) return; // never answered (the keeper's own timeout must end it)
      if (state.tooMany) {
        count("429");
        res.writeHead(429, { "retry-after": "1", "content-type": "application/json" }).end("{}");
        return;
      }
      let out;
      if (method === "getLatestLedger") out = ok(id, { id: "x", sequence: rpcLedger(), protocolVersion: 23 });
      else if (method === "getEvents") {
        const start = params && params.startLedger;
        if (start && start > rpcLedger()) out = fail(id, `startLedger must be between the oldest ledger: 1 and the latest ledger: ${rpcLedger()}`);
        else out = ok(id, { events: state.events.splice(0), latestLedger: rpcLedger(), cursor: "" });
      } else if (method === "simulateTransaction") {
        out = simulate(id, params);
        if (out && out.slowMs) {
          const { slowMs, out: later } = out;
          setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(later), slowMs);
          return;
        }
      }
      else if (method === "getLedgerEntries") out = ledgerEntries(id, params);
      else if (market && method === "sendTransaction") {
        out = sendTx(id, params);
        if (sendLost > 0) {
          sendLost--;
          res.writeHead(503, { "content-type": "application/json" }).end("{}"); // it got in; the answer is lost
          return;
        }
      }
      else if (market && method === "getTransaction") out = getTx(id, params);
      else if (method === "getFeeStats") out = ok(id, { sorobanInclusionFee: { p70: "100" }, inclusionFee: { p70: "100" }, latestLedger: rpcLedger() });
      else out = fail(id, `fake RPC: ${method} is not served`);
      if (latencyMs > 0) setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(out), latencyMs);
      else res.writeHead(200, { "content-type": "application/json" }).end(out);
    });
  });

  const horizon = http.createServer((req, res) => {
    if (!stream || !req.url.startsWith("/ledgers")) {
      res.writeHead(404).end();
      return;
    }
    state.streamConnections++;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write('retry: 1000\nevent: open\ndata: "hello"\n\n');
    const c = { res, sent: 0 };
    state.streamClients.add(c);
    req.on("close", () => state.streamClients.delete(c));
  });

  const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
  const rpcPort = await listen(rpcServer);
  const horizonPort = await listen(horizon);
  let second = null;
  if (secondRpc === "hang") {
    second = http.createServer((req) => {
      count("second:request");
      req.resume(); // read it, never answer
    });
    await listen(second);
  }
  return {
    state,
    rpcUrl: `http://127.0.0.1:${rpcPort}`,
    rpcUrl2: second ? `http://127.0.0.1:${second.address().port}` : null,
    horizonUrl: `http://127.0.0.1:${horizonPort}`,
    async close() {
      clearInterval(tick);
      for (const c of state.streamClients) c.res.end();
      rpcServer.closeAllConnections?.();
      horizon.closeAllConnections?.();
      second?.closeAllConnections?.();
      await Promise.all([new Promise((r) => rpcServer.close(r)), new Promise((r) => horizon.close(r)), second ? new Promise((r) => second.close(r)) : null]);
    },
  };
}
