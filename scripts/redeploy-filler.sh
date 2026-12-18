#!/usr/bin/env bash
# Redeploys the filler on TESTNET from a tagged release: deploys exactly the iora_filler.wasm the release workflow
# built and attested for that tag, never a local build.
#   1) downloads iora_filler.wasm and BUILD-MANIFEST.txt of the release; checks the build provenance attestation,
#      that the file's sha-256 is the one in the manifest, and that the manifest's commit is the tag's commit
#   2) (stops here with --dry-run and prints the deploy command)
#   3) deploys the file with the `dev` key, then checks that the new address runs exactly that hash and that its
#      version() is the expected one
#   4) writes testnet/filler.env (FILLER = new, FILLER_PREV = old; AQUA_ROUTER and PHOENIX_MULTIHOP kept) and records
#      the deployment in docs/deployments.json (the old address becomes "retired")
# The filler has no owner, no settings and no storage, and the vaults take it as an argument of fill_via: nothing on
# chain points at it, so nothing on chain changes besides the new contract. The old filler stays usable (rollback).
# Afterwards (each one a separate step to approve): update the tables in docs/DEPLOYMENTS.md and README.md, push the
# keeper (bash scripts/server.sh push keeper), deploy the web app (bash scripts/deploy-web.sh), and run
# bash scripts/verify-onchain.sh.
#
# Usage: bash scripts/redeploy-filler.sh <tag> [--dry-run]       (GH_REPO defaults to sirald/iora)
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
TAG="${1:-}"
DRY=0
[ "${2:-}" = "--dry-run" ] && DRY=1
[ -n "$TAG" ] || { echo "usage: bash scripts/redeploy-filler.sh <tag> [--dry-run]"; exit 2; }
REPO="${GH_REPO:-sirald/iora}"
NET=testnet
EXPECT_VERSION="${EXPECT_VERSION:-3}"
WASM=iora_filler.wasm
# the record step needs node: check before anything is deployed (in WSL, node may be only on the Windows side)
NODE=$(command -v node || command -v node.exe || true)
[ -n "$NODE" ] || { echo "node not found (needed to record the deployment): nothing done."; exit 2; }

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

echo "===== 1) The release file ($REPO $TAG) ====="
gh release download "$TAG" --repo "$REPO" -p "$WASM" -p BUILD-MANIFEST.txt -D "$dir"
gh attestation verify "$dir/$WASM" --repo "$REPO" > /dev/null
echo "attestation: verified ($REPO)"
sha=$(sha256sum "$dir/$WASM" | cut -d' ' -f1)
grep -qx "wasm $WASM sha256=$sha" "$dir/BUILD-MANIFEST.txt" || { echo "the file's sha-256 $sha is not the manifest's"; exit 1; }
commit=$(sed -n 's/^commit=//p' "$dir/BUILD-MANIFEST.txt")
case "$commit" in *uncommitted*) echo "the release was built with uncommitted changes: $commit"; exit 1 ;; esac
tagc=$(git rev-parse "refs/tags/$TAG^{commit}" 2> /dev/null || true)
[ -n "$tagc" ] && [ "$tagc" = "$commit" ] || { echo "the manifest's commit ($commit) is not the local tag's commit (${tagc:-tag not fetched})"; exit 1; }
echo "file:   $WASM sha256=$sha"
echo "commit: $commit ($TAG)"

[ -f testnet/filler.env ] && source testnet/filler.env
OLD="${FILLER:-}"
echo "old filler: ${OLD:-none} ($(stellar contract info hash --id "$OLD" --network $NET 2> /dev/null || echo '?'))"

if [ "$DRY" = 1 ]; then
  echo "DRY RUN: nothing deployed. The deploy would be:"
  echo "  stellar contract deploy --wasm <release $WASM> --source dev --network $NET"
  exit 0
fi

echo "===== 2) Deploy ($NET) ====="
DEP=$(stellar contract deploy --wasm "$dir/$WASM" --source dev --network $NET 2>&1)
NEW=$(echo "$DEP" | grep -oE '^C[A-Z0-9]{55}$' | tail -1)
[ -n "$NEW" ] || { echo "$DEP" | tail -6; echo "NOT deployed; the old filler stays in use."; exit 1; }
onchain=$(stellar contract info hash --id "$NEW" --network $NET)
[ "$onchain" = "$sha" ] || { echo "$NEW runs $onchain, not $sha: NOT recorded, the old filler stays in use."; exit 1; }
ver=$(stellar contract invoke --id "$NEW" --network $NET --source dev --send=no -- version | tr -d '"')
[ "$ver" = "$EXPECT_VERSION" ] || { echo "$NEW version() = $ver, expected $EXPECT_VERSION: NOT recorded."; exit 1; }
echo "new filler: $NEW (hash $onchain, version $ver)"

echo "===== 3) Record ====="
printf 'FILLER=%s\nFILLER_PREV=%s\nAQUA_ROUTER=%s\nPHOENIX_MULTIHOP=%s\n' "$NEW" "$OLD" "${AQUA_ROUTER:-}" "${PHOENIX_MULTIHOP:-}" > testnet/filler.env
"$NODE" scripts/record-deployment.mjs --network $NET --wasm $WASM --address "$NEW" --sha256 "$sha" --source-commit "$commit" \
  --deployed "$(date -u +%Y-%m-%d)" ${OLD:+--replaces "$OLD"} \
  --verified "$(date -u +%Y-%m-%d): deployed from release $TAG ($REPO), attested; on chain hash checked"
echo "DONE. Next (each approved separately): docs tables, keeper push, web deploy, bash scripts/verify-onchain.sh"
