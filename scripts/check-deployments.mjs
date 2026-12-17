#!/usr/bin/env node
// Does a build match what runs on chain? Compares each wasm of a build (wasm/BUILD-MANIFEST.txt) with the record of
// one network in docs/deployments.json, wasm by wasm: the hash of a file is compared only with the CURRENT records of
// that file on that network, address by address, never searched for anywhere in a document. Each file is:
//   same          every address on this network that runs this file runs exactly the hash of the build
//   differs       at least one such address runs another hash (the rows name which)
//   not recorded  the file is known but its hash on chain is not recorded (listed under not_recorded)
//   unknown       no current record of the file on this network
// A retired record (status "retired": the address was replaced) is kept for history and never counts.
// The record itself is checked first (hash and address format, one current record per network, file and address,
// an address-less record must name the contract that deploys it); an invalid record stops the check (exit 2).
//
//   node scripts/check-deployments.mjs [--network testnet] [--manifest wasm/BUILD-MANIFEST.txt]
//        [--record docs/deployments.json] [--markdown] [--strict] [--doc docs/DEPLOYMENTS.md]
//
// --markdown  prints a table (release notes); --strict  exits 1 unless every file is "same";
// --doc       also checks that the document shows every current record's hash, and its address, in a table row of
//             that contract (exit 1 if one is missing).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HASH = /^[0-9a-f]{64}$/;
const CONTRACT_ID = /^C[A-Z2-7]{55}$/;
const WASM = /^[a-z0-9_]+\.wasm$/;
const STATUSES = new Set(["current", "retired"]);

/** The wasm files and their sha-256 from a build manifest ("wasm <file> sha256=<hex>" lines). */
export function parseManifest(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^wasm (\S+) sha256=([0-9a-f]{64})\s*$/.exec(line.trim());
    if (m) out.set(m[1], m[2]);
  }
  return out;
}

const statusOf = (r) => r.status ?? "current";
const isCurrent = (r) => statusOf(r) === "current";

/** Problems in the record file (empty when it is valid). */
export function validateRecord(record) {
  const errors = [];
  const nets = record?.networks;
  if (!nets || typeof nets !== "object") return ["no networks"];
  for (const [net, recs] of Object.entries(nets)) {
    if (!Array.isArray(recs)) {
      errors.push(`${net}: not a list`);
      continue;
    }
    const seen = new Set();
    const currentIds = new Set(recs.filter((r) => isCurrent(r) && r.address).map((r) => r.address));
    recs.forEach((r, i) => {
      const at = `${net}[${i}] ${r?.contract ?? "?"}`;
      if (!r || typeof r.contract !== "string" || !r.contract.trim()) errors.push(`${at}: no contract name`);
      if (!WASM.test(r?.wasm ?? "")) errors.push(`${at}: wasm "${r?.wasm}" is not a wasm file name`);
      if (!HASH.test(r?.sha256 ?? "")) errors.push(`${at}: sha256 "${r?.sha256}" is not 64 lowercase hex digits`);
      if (!STATUSES.has(statusOf(r))) errors.push(`${at}: status "${r.status}" is not current or retired`);
      if (r?.address != null && !CONTRACT_ID.test(r.address)) errors.push(`${at}: address "${r.address}" is not a contract id`);
      if (r?.address == null) {
        if (!CONTRACT_ID.test(r?.deployed_by ?? "")) errors.push(`${at}: no address and no deployed_by contract`);
        else if (isCurrent(r) && !currentIds.has(r.deployed_by)) errors.push(`${at}: deployed_by ${r.deployed_by} is not a current address on ${net}`);
      }
      if (isCurrent(r)) {
        const key = `${r?.wasm} ${r?.address ?? `by ${r?.deployed_by}`}`;
        if (seen.has(key)) errors.push(`${at}: a second current record for ${key}`);
        seen.add(key);
      }
    });
  }
  return errors;
}

/** One file of a build against one network's current records:
 *  { wasm, built, status, onChain, contract, address, mismatched, note }. */
export function compareOne(wasm, built, record, network) {
  const recs = (record.networks?.[network] || []).filter((r) => r.wasm === wasm && isCurrent(r));
  if (!recs.length) {
    const why = record.not_recorded?.[wasm];
    return { wasm, built, status: why ? "not recorded" : "unknown", onChain: null, contract: null, address: null, mismatched: [], note: why || null };
  }
  const mismatched = recs.filter((r) => r.sha256 !== built);
  const r = mismatched[0] || recs[0];
  return {
    wasm,
    built,
    status: mismatched.length ? "differs" : "same",
    onChain: [...new Set(recs.map((x) => x.sha256))],
    contract: r.contract,
    address: recs.map((x) => x.address ?? `deployed by ${x.deployed_by}`).join(", "),
    mismatched: mismatched.map((x) => ({ address: x.address ?? `deployed by ${x.deployed_by}`, sha256: x.sha256 })),
    note: mismatched.length ? r.verified || null : null,
  };
}

/** Every file of a build against one network's record. */
export function compareBuild(manifest, record, network) {
  return [...manifest].map(([wasm, built]) => compareOne(wasm, built, record, network));
}

/** The name a document's table uses for a record: its contract name up to the first " (". */
export const shortName = (contract) => String(contract).split(" (")[0].trim();

/** Table rows (lines starting with "|") whose first cell starts with the contract's short name. */
function rowsOf(doc, contract) {
  const name = shortName(contract).toLowerCase();
  return String(doc)
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith("|"))
    .filter((l) => (l.split("|")[1] || "").trim().toLowerCase().startsWith(name));
}

/** Current records whose hash or address the document does not show in a table row of that contract. A hash that
 *  appears only in another contract's row, or outside a table, does not count. */
export function docDrift(record, doc) {
  const missing = [];
  for (const [net, recs] of Object.entries(record.networks || {})) {
    for (const r of recs.filter(isCurrent)) {
      const rows = rowsOf(doc, r.contract);
      if (!rows.some((l) => l.includes(r.sha256))) missing.push(`${net} ${r.contract}: hash ${r.sha256} is not in a "${shortName(r.contract)}" row`);
      if (r.address && !rows.some((l) => l.includes(r.address))) missing.push(`${net} ${r.contract}: address ${r.address} is not in a "${shortName(r.contract)}" row`);
    }
  }
  return missing;
}

export function markdown(rows, network) {
  const lines = [`| File | sha-256 | On ${network} |`, "|---|---|---|"];
  for (const r of rows) {
    const where =
      r.status === "same"
        ? `same (${r.contract}, ${r.address.startsWith("C") ? `\`${r.address}\`` : r.address})`
        : r.status === "differs"
          ? `**differs**: on chain ${r.mismatched.map((m) => `\`${m.sha256}\` at ${m.address.startsWith("C") ? `\`${m.address}\`` : m.address}`).join(", ")}`
          : r.status;
    lines.push(`| \`${r.wasm}\` | \`${r.built}\` | ${where} |`);
  }
  return lines.join("\n");
}

export function main(argv, { read = (p) => fs.readFileSync(p, "utf8"), log = console.log, err = console.error } = {}) {
  const arg = (name, dflt) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : dflt;
  };
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const network = arg("--network", "testnet");
  const record = JSON.parse(read(path.resolve(root, arg("--record", "docs/deployments.json"))));
  const invalid = validateRecord(record);
  if (invalid.length) {
    for (const e of invalid) err(`invalid record: ${e}`);
    return 2;
  }
  if (!record.networks?.[network]) {
    err(`no record for network "${network}"`);
    return 2;
  }
  const manifest = parseManifest(read(path.resolve(root, arg("--manifest", "wasm/BUILD-MANIFEST.txt"))));
  if (!manifest.size) {
    err("the manifest lists no wasm file");
    return 2;
  }
  const rows = compareBuild(manifest, record, network);
  if (argv.includes("--markdown")) log(markdown(rows, network));
  else for (const r of rows) log(`${r.status.padEnd(12)} ${r.wasm} ${r.built}${r.status === "differs" ? ` (on chain: ${r.mismatched.map((m) => `${m.sha256} at ${m.address}`).join("; ")})` : ""}`);
  let code = 0;
  const doc = arg("--doc", null);
  if (doc) {
    const missing = docDrift(record, read(path.resolve(root, doc)));
    for (const m of missing) err(`document out of date: ${m}`);
    if (missing.length) code = 1;
  }
  if (argv.includes("--strict") && rows.some((r) => r.status !== "same")) code = 1;
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
