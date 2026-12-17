#!/usr/bin/env node
// Records a new deployment in docs/deployments.json: the record of the address it replaces (if any) becomes
// "retired" (kept for history, never counted by scripts/check-deployments.mjs) and a new "current" record is added.
// The result is validated before it is written; an invalid result writes nothing (exit 2).
//
//   node scripts/record-deployment.mjs --network testnet --wasm iora_filler.wasm --contract "Filler (version 3)" \
//        --address C... --sha256 <hex> --source-commit <sha> --deployed 2026-12-18 [--replaces C...] \
//        [--verified "<text>"] [--record docs/deployments.json]
//
// Rolling back is the same call the other way round: --address <old> --replaces <new> (the old record becomes
// current again, the new one retired).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateRecord } from "./check-deployments.mjs";

/** A copy of `record` with the deployment recorded. Throws when the arguments or the result are invalid. */
export function recordDeployment(record, { network, wasm, contract, address, sha256, source_commit = null, deployed, replaces = null, verified = null }) {
  const out = structuredClone(record);
  const list = out.networks?.[network];
  if (!list) throw new Error(`no record for network "${network}"`);
  const old = replaces ? list.find((r) => r.address === replaces && r.wasm === wasm) : null;
  if (replaces && !old) throw new Error(`no ${wasm} record at ${replaces} on ${network}`);
  if (replaces === address) throw new Error("an address cannot replace itself");
  if (old) {
    old.status = "retired";
    old.retired = deployed;
    old.replaced_by = address;
  }
  const back = list.find((r) => r.address === address && r.wasm === wasm);
  if (back) {
    // rolling back to an address recorded before: it becomes current again (its hash must still be the recorded one)
    if (back.sha256 !== sha256) throw new Error(`${address} is recorded with ${back.sha256}, not ${sha256}`);
    back.status = "current";
    delete back.retired;
    delete back.replaced_by;
  } else {
    const at = old ? list.indexOf(old) + 1 : list.length;
    list.splice(at, 0, {
      contract: contract ?? old?.contract,
      wasm,
      address,
      status: "current",
      deployed,
      sha256,
      source_commit,
      verified: verified ?? `${deployed}: deployed from the release file with this hash`,
    });
  }
  const errors = validateRecord(out);
  if (errors.length) throw new Error(`the result is not a valid record:\n${errors.join("\n")}`);
  return out;
}

function main(argv) {
  const arg = (name, dflt = null) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : dflt;
  };
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const file = path.resolve(root, arg("--record", "docs/deployments.json"));
  const need = ["--network", "--wasm", "--address", "--sha256", "--deployed"];
  const missing = need.filter((n) => !arg(n));
  if (missing.length) {
    console.error(`missing: ${missing.join(" ")}`);
    return 2;
  }
  try {
    const rec = recordDeployment(JSON.parse(fs.readFileSync(file, "utf8")), {
      network: arg("--network"),
      wasm: arg("--wasm"),
      contract: arg("--contract"),
      address: arg("--address"),
      sha256: arg("--sha256"),
      source_commit: arg("--source-commit"),
      deployed: arg("--deployed"),
      replaces: arg("--replaces"),
      verified: arg("--verified"),
    });
    fs.writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`);
    console.log(`recorded: ${arg("--wasm")} at ${arg("--address")} on ${arg("--network")}${arg("--replaces") ? ` (replaces ${arg("--replaces")})` : ""}`);
    return 0;
  } catch (e) {
    console.error(e.message);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
