#!/usr/bin/env bash
# Read-only: fetches the wasm every recorded address runs (Stellar CLI, public RPC) and compares its sha-256 with
# docs/deployments.json. Sends no transaction and needs no key. Exit 0 when every address runs its recorded hash.
#
#   bash scripts/verify-onchain.sh [testnet]
#
# Only current records are checked (a retired one was replaced). Records without an address (the vault: each owner's vault is deployed by the factory) are skipped here; the
# factory's get_config shows the vault code hash it deploys.
set -uo pipefail
cd "$(dirname "$0")/.."
NET="${1:-testnet}"
command -v stellar > /dev/null || { echo "the Stellar CLI is not installed"; exit 2; }
command -v node > /dev/null || { echo "Node is not installed (it reads docs/deployments.json)"; exit 2; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

bad=0
checked=0
list=$(node -e '
  const r = JSON.parse(require("fs").readFileSync("docs/deployments.json", "utf8"));
  // retired records (replaced addresses) are history: not checked
  for (const x of r.networks[process.argv[1]] || []) if ((x.status || "current") === "current") console.log([x.wasm, x.address || "-", x.sha256].join("\t"));
' "$NET" | tr -d '\r') || { echo "could not read docs/deployments.json"; exit 2; }
while IFS=$'\t' read -r wasm address want; do
  # "-": no address of its own (the vault, deployed by the factory; its code hash is in the factory's get_config)
  [ "$address" != "-" ] || continue
  if ! stellar contract fetch --id "$address" --network "$NET" -o "$tmp/$wasm" > /dev/null 2>&1; then
    echo "unknown  $wasm $address (could not fetch)"
    bad=1
    continue
  fi
  checked=$((checked + 1))
  got=$(sha256sum "$tmp/$wasm" | cut -d' ' -f1)
  if [ "$got" = "$want" ]; then
    echo "same     $wasm $address $got"
  else
    echo "DIFFERS  $wasm $address on chain $got, recorded $want"
    bad=1
  fi
done <<< "$list"
# Nothing checked is not a pass (no record for this network, or every fetch skipped).
[ "$checked" -gt 0 ] || { echo "no address was checked on $NET"; exit 2; }
exit "$bad"
