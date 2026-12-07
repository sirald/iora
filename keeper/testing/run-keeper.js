// The real keeper.js (unchanged, in a temporary copy) run as its own process against the fake network
// (fake-net.js), for the end-to-end tests. Nothing leaves the machine: a test network passphrase (no testnet
// defaults), keys made for the test, no Telegram, no price band (so no oracle and no exchange prices), no .env or
// testnet files.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { FAKE_PASSPHRASE } from "./fake-net.js";

const keeperDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const temps = [];
const U = 10_000_000n;

/** A random contract address. */
export const cid = () => StrKey.encodeContract(crypto.randomBytes(32));

/** One vault with one order: sells 100 USDC for XLM at 0.2 USDC per XLM at most; the pool pays 10 XLM per USDC. */
export const marketOf = (extra = {}) => ({ vault: cid(), usdc: cid(), xlm: cid(), rate: 10, orders: [{ amount: 100n * U, limit: 2_000_000n }], ...extra });

/** Removes the temporary copies runKeeper made (call it from `after`). */
export function removeTemps() {
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}

/**
 * Runs `node keeper.js <args>` in a temporary copy against `net` until it exits (killed after maxMs).
 * Resolves { code, out (its log), status (status.json or null), key (its keypair) }.
 */
export function runKeeper(net, market, extraEnv = {}, args = ["--once"], maxMs = 60_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iora-keeper-e2e-"));
  temps.push(dir);
  const run = path.join(dir, "keeper");
  fs.mkdirSync(run);
  for (const f of ["keeper.js", "lib.js", "package.json"]) fs.copyFileSync(path.join(keeperDir, f), path.join(run, f));
  fs.symlinkSync(path.join(keeperDir, "node_modules"), path.join(run, "node_modules"), "junction");
  const key = extraEnv.KEEPER_SECRET ? Keypair.fromSecret(extraEnv.KEEPER_SECRET) : Keypair.random();
  const env = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    NETWORK_PASSPHRASE: FAKE_PASSPHRASE,
    RPC_URL: net.rpcUrl,
    HORIZON_URL: net.horizonUrl,
    FACTORY: cid(),
    USDC: market ? market.usdc : cid(),
    XLM: market ? market.xlm : cid(),
    ROUTER: cid(),
    KEEPER_SECRET: key.secret(),
    KEEPER_WORKERS: "0",
    VENUE_MAX_DEVIATION_BPS: "0", // no price band: the fake network has no oracle
    CEX_PRICES: "0",
    RPC_TIMEOUT_MS: "1500",
    RPC_MAX_RPS: "50",
    LEDGER_SEC: "1",
    TX_POLL_MS: "250",
    ...extraEnv,
  };
  const child = spawn(process.execPath, ["keeper.js", ...args], { cwd: run, env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), maxMs);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      let status = null;
      try {
        status = JSON.parse(fs.readFileSync(path.join(run, "status.json"), "utf8"));
      } catch {}
      resolve({ code: signal ? signal : code, out, status, key });
    });
  });
}
