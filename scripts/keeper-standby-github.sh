#!/usr/bin/env bash
# The STANDBY keeper on GitHub Actions (.github/workflows/keeper-standby.yml), TESTNET only: set it up, turn it on or
# off, check it. The standby is a second keeper with a key of its own; it fills only what the primary keeper (on the
# server) leaves fillable for the grace. Run it yourself, in WSL Ubuntu, in the project folder:
#
#   bash scripts/keeper-standby-github.sh setup [--rpc URL] [--primary G...] [--grace N]
#       1) a testnet key "keeper-standby" in the Stellar CLI, funded by friendbot (its secret key is never shown)
#       2) its USDC trustline (sell orders pay the fill fee in USDC; keeper.js --once does not add it)
#       3) the repository secret KEEPER_STANDBY_SECRET (straight from the Stellar CLI to GitHub), the variables
#          PRIMARY_KEEPER, STANDBY_RPC_URL (STANDBY_GRACE_LEDGERS with --grace) and KEEPER_STANDBY=0, and the
#          Telegram secrets from keeper/.env if the repository has none yet
#       It does not turn the standby on. Running it again is safe; after a testnet reset it funds the key again.
#       --rpc      an RPC other than the primary keeper's (default https://soroban-testnet.stellar.org, no sign-up).
#                  An address with a key in it is refused: that one goes in a secret (gh secret set STANDBY_RPC_URL)
#       --primary  the primary keeper's G address (default: the Stellar CLI key "keeper")
#   bash scripts/keeper-standby-github.sh on               turn it on (KEEPER_STANDBY=1) once setup is done
#   bash scripts/keeper-standby-github.sh off              turn it off (KEEPER_STANDBY=0): scheduled runs are skipped
#   bash scripts/keeper-standby-github.sh status           what is set (never a secret's value), the key, recent runs
#   bash scripts/keeper-standby-github.sh run [--grace N]  one run now, for a drill (needs "on"; --grace 0: a race)
#
# It never pushes code. GitHub runs the workflow only from the default branch (main): nothing runs until main with
# .github/workflows/keeper-standby.yml is pushed. Checked without GitHub or keys by keeper-standby-github-selftest.sh.
cd "$(dirname "$0")/.." || exit 1
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"

clean() { sed -E 's/S[A-Z2-7]{55}/S***/g'; } # no secret key ever reaches the screen
die() { echo "STOP: $*" | clean; exit 1; }
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 1; }
isG() { [[ "${1:-}" =~ ^G[A-Z2-7]{55}$ ]]; }

CMD="${1:-}"
case "$CMD" in setup | on | off | status | run) shift ;; *) usage ;; esac
RPC="" PRIMARY="" GRACE=""
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "an option needs a value (see: bash scripts/keeper-standby-github.sh)"
  case "$CMD:$1" in
    setup:--rpc) RPC="$2" ;;
    setup:--primary) PRIMARY="$2" ;;
    setup:--grace | run:--grace) GRACE="$2" ;;
    *) die "an option that \"$CMD\" does not take (see: bash scripts/keeper-standby-github.sh)" ;;
  esac
  shift 2
done
[ -z "$GRACE" ] || { [[ "$GRACE" =~ ^[0-9]{1,5}$ ]] && [ "$GRACE" -le 17280 ]; } || die "--grace: a whole number of ledgers, 0 to 17280"

KEY=keeper-standby  # the Stellar CLI name of the standby's key
PRIMARY_KEY=keeper  # the Stellar CLI name of the primary keeper's key
REPO_NAME=iora-code
WORKFLOW=keeper-standby.yml
N="--network testnet"
HORIZON=https://horizon-testnet.stellar.org
FRIENDBOT=https://friendbot.stellar.org
DEFAULT_RPC=https://soroban-testnet.stellar.org
WAIT=${KEEPER_STANDBY_WAIT_SEC:-5} # seconds between checks while testnet catches up (the selftest uses 0)
USDC_ISSUER=$(grep -E '^USDC_ISSUER=' testnet/addr.env 2>/dev/null | head -1 | cut -d= -f2 | tr -d '\r[:space:]')
USDC_ISSUER=${USDC_ISSUER:-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5}

command -v gh > /dev/null || die "gh (GitHub CLI) is missing. First: bash scripts/github-backup.sh"
gh auth status > /dev/null 2>&1 || die "gh is not signed in to GitHub. First: bash scripts/github-backup.sh"
LOGIN=$(gh api user --jq .login 2>/dev/null)
[ -n "$LOGIN" ] || die "could not read the GitHub user"
REPO="$LOGIN/$REPO_NAME"

need_tools() {
  local c
  for c in stellar curl python3; do command -v "$c" > /dev/null || die "$c is missing"; done
}
var() { gh api "repos/$REPO/actions/variables/$1" --jq .value 2>/dev/null; }       # a repository variable, or nothing
has_secret() { gh api "repos/$REPO/actions/secrets/$1" --silent > /dev/null 2>&1; } # is it set? (never its value)
setvar() { gh variable set "$1" -b "$2" -R "$REPO" > /dev/null || die "the variable $1 could not be set"; echo "variable $1 = $2"; }
setsecret() { printf '%s' "$2" | gh secret set "$1" -R "$REPO" > /dev/null || die "the secret $1 could not be saved"; echo "secret $1 saved (the value is not shown)"; }
address() { stellar keys address "$1" 2>/dev/null | grep -oE 'G[A-Z2-7]{55}' | head -1; }
on_main() { gh api "repos/$REPO/contents/.github/workflows/$WORKFLOW" --silent > /dev/null 2>&1; }
schedule() { grep -oE 'cron: "[^"]+"' ".github/workflows/$WORKFLOW" 2>/dev/null | head -1 | cut -d'"' -f2; }
envval() { [ -f keeper/.env ] && grep -E "^$1=" keeper/.env | head -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//'; }

# The account on testnet as Horizon has it: "<XLM balance> <USDC trustline: yes|no>"; fails when it does not exist.
acct() {
  curl -s --max-time 20 "$HORIZON/accounts/$1" | python3 -c '
import json, sys
try:
    b = json.load(sys.stdin)["balances"]
except Exception:
    sys.exit(1)
xlm = next((x["balance"] for x in b if x.get("asset_type") == "native"), "0")
usdc = any(x.get("asset_code") == "USDC" and x.get("asset_issuer") == sys.argv[1] for x in b)
print(xlm, "yes" if usdc else "no")' "$USDC_ISSUER"
}

# An RPC address goes into a repository variable, and variables are not hidden: refuse one that seems to carry a key.
check_rpc() {
  case "$1" in https://?*) ;; *) die "--rpc: an https:// address" ;; esac
  [[ "$1" =~ [[:space:]] ]] && die "--rpc: an address without spaces"
  if [[ "$1" == *"?"* || "$1" == *"@"* || "$1" =~ /[A-Za-z0-9_-]{20,}(/|$) ]]; then
    die "--rpc: this address seems to carry a key, and variables are not hidden. Put it in a secret instead: gh secret set STANDBY_RPC_URL -R $REPO"
  fi
}

# A private repository has 2,000 free Actions minutes a month (GitHub Free): a schedule of every few minutes uses them up.
minutes_note() {
  local vis
  vis=$(gh repo view "$REPO" --json visibility --jq .visibility 2>/dev/null)
  case "$vis:$(schedule)" in
    PRIVATE:\*/*) echo "WARNING: $REPO is private and the schedule \"$(schedule)\" runs every few minutes: the free Actions minutes (2,000 a month) run out. Hourly (\"41 * * * *\") fits." ;;
  esac
}

setup() {
  need_tools
  [ -n "$PRIMARY" ] || PRIMARY=$(address "$PRIMARY_KEY")
  isG "$PRIMARY" || die "the primary keeper's address is unknown: give it with --primary G... (its address, never a secret key)"
  RPC=${RPC:-$DEFAULT_RPC}
  check_rpc "$RPC"
  echo "Repository: $REPO"
  echo "Primary keeper: $PRIMARY"

  # 1) The key: made once and kept by the Stellar CLI (like the primary's "keeper"); friendbot funds it.
  if [ -z "$(address "$KEY")" ]; then
    stellar keys generate "$KEY" $N --fund > /dev/null 2>&1 || die "the key $KEY could not be made; to see why: stellar keys generate $KEY --network testnet --fund"
    echo "Key $KEY made."
  fi
  local addr info i s t v
  addr=$(address "$KEY")
  isG "$addr" || die "the address of the key $KEY could not be read"
  [ "$addr" != "$PRIMARY" ] || die "$KEY has the primary keeper's own address: a standby needs a key of its own (the same key collides on sequence numbers)"
  echo "Standby keeper: $addr"
  if ! acct "$addr" > /dev/null; then
    curl -s --max-time 30 "$FRIENDBOT/?addr=$addr" > /dev/null # a new account, or the same one after a testnet reset
    for i in 1 2 3 4 5 6; do acct "$addr" > /dev/null && break; sleep "$WAIT"; done
  fi
  info=$(acct "$addr") || die "$addr is not on testnet (friendbot did not fund it); run setup again later"
  echo "XLM: ${info% *}"

  # 2) The USDC trustline: sell orders pay the keeper's fill fee in USDC; without it those fills fail (error 13).
  if [ "${info#* }" = yes ]; then
    echo "USDC trustline: already there."
  else
    stellar tx new change-trust --source "$KEY" $N --line "USDC:$USDC_ISSUER" 2>&1 | clean | tail -1
    for i in 1 2 3 4; do info=$(acct "$addr") && [ "${info#* }" = yes ] && break; sleep "$WAIT"; done
    [ "${info#* }" = yes ] || die "the USDC trustline is not there; run setup again"
    echo "USDC trustline: added."
  fi

  # 3) GitHub. The secret key goes from the Stellar CLI straight into the repository's encrypted secrets.
  s=$(stellar keys secret "$KEY" 2>/dev/null | grep -oE 'S[A-Z2-7]{55}' | head -1)
  [ -n "$s" ] || die "the secret key of $KEY could not be read from the Stellar CLI"
  setsecret KEEPER_STANDBY_SECRET "$s"
  s=""
  setvar PRIMARY_KEEPER "$PRIMARY"
  setvar STANDBY_RPC_URL "$RPC"
  [ -z "$GRACE" ] || setvar STANDBY_GRACE_LEDGERS "$GRACE"
  # Telegram: the primary keeper's bot and chat (the standby's messages start with "[Iora standby]").
  for t in TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID; do
    if has_secret "$t"; then
      echo "secret $t: already there."
      continue
    fi
    v=$(envval "$t")
    if [ -n "$v" ]; then setsecret "$t" "$v"; else echo "secret $t: not set (no value in keeper/.env): the standby sends no Telegram messages."; fi
  done
  v=""
  [ -n "$(var KEEPER_STANDBY)" ] || setvar KEEPER_STANDBY 0
  echo
  echo "Set up; the standby is $([ "$(var KEEPER_STANDBY)" = 1 ] && echo ON || echo 'still OFF'). Next:"
  echo "  1) main with .github/workflows/$WORKFLOW on GitHub (scheduled runs come only from the default branch)"
  echo "  2) the primary keeper on the same commit (bash scripts/server.sh push)"
  echo "  3) bash scripts/keeper-standby-github.sh on"
}

turn_on() {
  has_secret KEEPER_STANDBY_SECRET || die "the KEEPER_STANDBY_SECRET secret is missing. First: bash scripts/keeper-standby-github.sh setup"
  isG "$(var PRIMARY_KEEPER)" || die "the PRIMARY_KEEPER variable is missing. First: bash scripts/keeper-standby-github.sh setup"
  [ -n "$(var STANDBY_RPC_URL)" ] || has_secret STANDBY_RPC_URL || die "STANDBY_RPC_URL is missing. First: bash scripts/keeper-standby-github.sh setup"
  setvar KEEPER_STANDBY 1
  if on_main; then
    gh workflow enable "$WORKFLOW" -R "$REPO" > /dev/null 2>&1 # also after GitHub turned it off (60 days without activity, public repositories)
    echo "The standby keeper is ON: schedule \"$(schedule)\" (UTC)."
  else
    echo "KEEPER_STANDBY=1, but .github/workflows/$WORKFLOW is not on the default branch yet: it starts once main with it is pushed."
  fi
  minutes_note
  echo "Runs: https://github.com/$REPO/actions/workflows/$WORKFLOW"
}

turn_off() {
  setvar KEEPER_STANDBY 0
  echo "The standby keeper is OFF: scheduled runs are skipped (a skipped run costs no minutes)."
}

status() {
  need_tools
  local vis branch addr info t
  vis=$(gh repo view "$REPO" --json visibility --jq .visibility 2>/dev/null)
  branch=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name 2>/dev/null)
  echo "Repository: $REPO (${vis:-?}; default branch ${branch:-?})"
  if on_main; then
    echo "Workflow $WORKFLOW: on ${branch:-the default branch}, state $(gh api "repos/$REPO/actions/workflows/$WORKFLOW" --jq .state 2>/dev/null || echo '?')"
  else
    echo "Workflow $WORKFLOW: NOT on ${branch:-the default branch} yet: nothing runs until main with it is pushed."
  fi
  echo "Schedule in this checkout: \"$(schedule)\" (UTC)"
  minutes_note
  echo "KEEPER_STANDBY=$(var KEEPER_STANDBY)   (1 = on)"
  echo "PRIMARY_KEEPER=$(var PRIMARY_KEEPER)"
  if has_secret STANDBY_RPC_URL; then echo "STANDBY_RPC_URL: a secret (not shown)"; else echo "STANDBY_RPC_URL=$(var STANDBY_RPC_URL)"; fi
  echo "STANDBY_GRACE_LEDGERS=$(var STANDBY_GRACE_LEDGERS)   (empty = 12, about a minute)"
  for t in KEEPER_STANDBY_SECRET TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID; do
    if has_secret "$t"; then echo "secret $t: set"; else echo "secret $t: MISSING"; fi
  done
  addr=$(address "$KEY")
  if ! isG "$addr"; then
    echo "Key $KEY: not in this machine's Stellar CLI"
  elif info=$(acct "$addr"); then
    echo "Key $KEY: $addr, ${info% *} XLM, USDC trustline: ${info#* }"
  else
    echo "Key $KEY: $addr, NOT on testnet (after a testnet reset: run setup again)"
  fi
  echo "Recent runs:"
  gh run list --workflow "$WORKFLOW" -R "$REPO" -L 5 2>/dev/null | clean
  echo "(In a public repository GitHub turns scheduled workflows off after 60 days without activity; \"on\" turns it back on.)"
}

run_now() {
  [ "$(var KEEPER_STANDBY)" = 1 ] || die "the standby is off, so the run would be skipped. First: bash scripts/keeper-standby-github.sh on"
  if [ -n "$GRACE" ]; then
    gh workflow run "$WORKFLOW" -R "$REPO" -f "grace=$GRACE" > /dev/null || die "the run could not be started (is $WORKFLOW on the default branch?)"
    [ "$GRACE" != 0 ] || echo "grace 0, a race drill: the standby sends at once; when the primary sends too, one of the two fails on chain (a fee) and logs \"filled by someone else first\", without a pause."
  else
    gh workflow run "$WORKFLOW" -R "$REPO" > /dev/null || die "the run could not be started (is $WORKFLOW on the default branch?)"
  fi
  echo "Started. Runs: https://github.com/$REPO/actions/workflows/$WORKFLOW"
}

case "$CMD" in
  setup) setup ;;
  on) turn_on ;;
  off) turn_off ;;
  status) status ;;
  run) run_now ;;
esac
