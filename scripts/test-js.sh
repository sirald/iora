#!/usr/bin/env bash
# The JavaScript side: installs each package from its lockfile (npm ci), runs its tests, and builds the web app.
# CI and the release workflow run it as a required job (a failing test stops the release); locally:
#
#   bash scripts/test-js.sh            # all of it
#   bash scripts/test-js.sh keeper     # one package
#
# Packages: web (tests and the Vite build), keeper, scripts/price-bot, scripts/blend-borrower, scripts/monitor,
# and the deployment record check (scripts/check-deployments.test.mjs). Exit code: the number of failed steps.
set -uo pipefail
cd "$(dirname "$0")/.."

PACKAGES=(web keeper scripts/price-bot scripts/blend-borrower scripts/monitor)
[ $# -gt 0 ] && PACKAGES=("$@")
failed=()

step() {
  local name="$1"
  shift
  echo "===== $name ====="
  if "$@"; then echo "ok: $name"; else
    echo "FAILED: $name"
    failed+=("$name")
  fi
}

for p in "${PACKAGES[@]}"; do
  [ -f "$p/package.json" ] || { echo "no package: $p"; failed+=("$p"); continue; }
  step "$p: npm ci" npm --prefix "$p" ci --no-audit --no-fund
  step "$p: tests" npm --prefix "$p" test
  if [ "$p" = "web" ]; then step "web: build" npm --prefix web run build; fi
done
if [ $# -eq 0 ]; then step "deployment record" node --test scripts/check-deployments.test.mjs; fi

echo
if [ ${#failed[@]} -eq 0 ]; then
  echo "===== JS DONE: every step passed ====="
else
  echo "===== JS FAILED: ${failed[*]} ====="
fi
exit "${#failed[@]}"
