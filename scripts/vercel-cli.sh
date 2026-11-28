# Sourced by scripts/deploy-web.sh and scripts/beta.sh. Defines vercel_cli: the Vercel CLI at a pinned version,
# always run with a Linux Node.
# - Linux Node: in WSL the first npx on PATH can be the Windows one (on 28 Nov 2026 nvm's default alias lts/* did not
#   resolve, so no Linux node was on PATH). The Windows CLI cannot use a Linux folder such as /tmp/...: cmd.exe falls
#   back to C:\Windows, and a publish from there tried to upload C:\Windows itself (it stopped on a permission error,
#   nothing was sent). So the Windows Node seen through WSL is never used here; without a Linux Node nothing runs.
# - Pinned version: a new CLI release runs with the Vercel login and the site's secrets, so a release is used only
#   once it has been out for about two weeks. VERCEL_CLI=vercel@x.y.z overrides it for one run.
VERCEL_CLI="${VERCEL_CLI:-vercel@65.16.0}"

# The bin folder of a working Linux Node that has npx next to it: the first node on PATH unless it is the Windows
# one, otherwise the newest version installed with nvm.
vercel_node_bin() {
  local n d
  n=$(command -v node 2>/dev/null || true)
  case "$n" in /mnt/*|*.exe) n="" ;; esac
  if [ -n "$n" ] && [ -x "$(dirname "$n")/npx" ] && "$n" -v > /dev/null 2>&1; then dirname "$n"; return 0; fi
  while IFS= read -r d; do
    [ -x "$d/node" ] && [ -x "$d/npx" ] && "$d/node" -v > /dev/null 2>&1 && { echo "$d"; return 0; }
  done < <(ls -d "${NVM_DIR:-$HOME/.nvm}"/versions/node/v*/bin 2>/dev/null | sort -rV)
  return 1
}

if ! VERCEL_NODE_BIN=$(vercel_node_bin); then
  echo "No Linux Node found: the Windows Node seen through WSL cannot run the Vercel CLI safely here."
  echo "Install one in WSL (for example: nvm install 22), then run this again. Nothing was changed."
  exit 1
fi
vercel_cli() { PATH="$VERCEL_NODE_BIN:$PATH" "$VERCEL_NODE_BIN/npx" --yes "$VERCEL_CLI" "$@"; }
