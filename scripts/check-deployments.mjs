#!/usr/bin/env node
// Does a build match what runs on chain? Compares each wasm of a build (wasm/BUILD-MANIFEST.txt) with the record of
// one network in docs/deployments.json, wasm by wasm: the hash of a file is compared only with the records of that
// file on that network (contract and address), never searched for anywhere in a document. Each file is:
//   same          the build gives the hash running on chain
//   differs       the file is deployed there, with another hash
//   not recorded  the file is known but its hash on chain is not recorded (listed under not_recorded)
//   unknown       no record of the file on this network
//
//   node scripts/check-deployments.mjs [--network testnet] [--manifest wasm/BUILD-MANIFEST.txt]
//        [--record docs/deployments.json] [--markdown] [--strict] [--doc docs/DEPLOYMENTS.md]
//
// --markdown  prints a table (release notes); --strict  exits 1 unless every file is "same";
// --doc       also checks that the document shows every record's hash and address (exit 1 if one is missing).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The wasm files and their sha-256 from a build manifest ("wasm <file> sha256=<hex>" lines). */
export function parseManifest(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^wasm (\S+) sha256=([0-9a-f]{64})\s*$/.exec(line.trim());
    if (m) out.set(m[1], m[2]);
  }
  return out;
}

/** One file of a build against one network's record: { wasm, built, status, onChain, contract, address }. */
export function compareOne(wasm, built, record, network) {
  const recs = (record.networks?.[network] || []).filter((r) => r.wasm === wasm);
  if (!recs.length) {
    const why = record.not_recorded?.[wasm];
    return { wasm, built, status: why ? "not recorded" : "unknown", onChain: null, contract: null, address: null, note: why || null };
  }
  const hit = recs.find((r) => r.sha256 === built);
  const r = hit || recs[0];
  return {
    wasm,
    built,
    status: hit ? "same" : "differs",
    onChain: recs.map((x) => x.sha256),
    contract: r.contract,
    address: r.address,
    note: hit ? null : r.verified || null,
  };
}

/** Every file of a build against one network's record. */
export function compareBuild(manifest, record, network) {
  return [...manifest].map(([wasm, built]) => compareOne(wasm, built, record, network));
}

/** Records whose hash or address the document does not show (the document is written from the record). */
export function docDrift(record, doc) {
  const missing = [];
  for (const [net, recs] of Object.entries(record.networks || {})) {
    for (const r of recs) {
      if (!doc.includes(r.sha256)) missing.push(`${net} ${r.contract}: hash ${r.sha256} is not in the document`);
      if (r.address && !doc.includes(r.address)) missing.push(`${net} ${r.contract}: address ${r.address} is not in the document`);
    }
  }
  return missing;
}

export function markdown(rows, network) {
  const lines = [`| File | sha-256 | On ${network} |`, "|---|---|---|"];
  for (const r of rows) {
    const where = r.status === "same" ? `same (${r.contract}${r.address ? `, \`${r.address}\`` : ""})` : r.status === "differs" ? `**differs**: on chain \`${r.onChain.join("`, `")}\`` : r.status;
    lines.push(`| \`${r.wasm}\` | \`${r.built}\` | ${where} |`);
  }
  return lines.join("\n");
}

function main(argv) {
  const arg = (name, dflt) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : dflt;
  };
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const network = arg("--network", "testnet");
  const manifest = parseManifest(fs.readFileSync(path.resolve(root, arg("--manifest", "wasm/BUILD-MANIFEST.txt")), "utf8"));
  const record = JSON.parse(fs.readFileSync(path.resolve(root, arg("--record", "docs/deployments.json")), "utf8"));
  if (!record.networks?.[network]) {
    console.error(`no record for network "${network}"`);
    return 2;
  }
  if (!manifest.size) {
    console.error("the manifest lists no wasm file");
    return 2;
  }
  const rows = compareBuild(manifest, record, network);
  if (argv.includes("--markdown")) console.log(markdown(rows, network));
  else for (const r of rows) console.log(`${r.status.padEnd(12)} ${r.wasm} ${r.built}${r.status === "differs" ? ` (on chain ${r.onChain.join(", ")})` : ""}`);
  let code = 0;
  const doc = arg("--doc", null);
  if (doc) {
    const missing = docDrift(record, fs.readFileSync(path.resolve(root, doc), "utf8"));
    for (const m of missing) console.error(`document out of date: ${m}`);
    if (missing.length) code = 1;
  }
  if (argv.includes("--strict") && rows.some((r) => r.status !== "same")) code = 1;
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
