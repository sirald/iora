#!/usr/bin/env bash
# Checks scripts/keeper-standby-github.sh without GitHub, a network or real keys: a copy runs in a temporary folder
# with stub gh, stellar and curl commands (first on PATH, through HOME; the environment is emptied) that keep their
# state in files. Nothing is sent anywhere. The keys and the Telegram token are made up, and in every case one check
# is that none of them reaches the screen. The stubs talk too much on purpose (the key on stdout, like a careless CLI).
#   bash scripts/keeper-standby-github-selftest.sh      exit 0 = every case behaved
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
TOP=$(mktemp -d)
trap 'rm -rf "$TOP"' EXIT
fails=0
rep() { printf "%0.s$1" $(seq 1 "$2"); } # rep X 3 -> XXX
ISSUER="G$(rep U 55)"
G_PRIMARY="G$(rep P 55)"
S_PRIMARY="S$(rep Q 55)"
G_STANDBY="G$(rep B 55)"
S_STANDBY="S$(rep C 55)"
TG_TOKEN="123456789:$(rep T 35)"
TG_CHAT="-100123"

stubs() { # dir: the stub commands, in dir/.local/bin
  local b="$1/.local/bin"
  mkdir -p "$b"
  cat > "$b/gh" << 'EOF'
#!/usr/bin/env bash
echo "gh $*" >> "$STATE/calls"
case "$1" in
  auth) exit 0 ;;
  api)
    case "$2" in
      user) echo tester ;;
      repos/*/actions/variables/*) [ -f "$STATE/var_${2##*/}" ] && cat "$STATE/var_${2##*/}" || exit 1 ;;
      repos/*/actions/secrets/*) [ -f "$STATE/secret_${2##*/}" ] || exit 1 ;;
      repos/*/contents/*) [ -f "$STATE/on_main" ] || exit 1 ;;
      repos/*/actions/workflows/*) echo active ;;
      *) exit 1 ;;
    esac ;;
  variable)
    [ "$2" = set ] || exit 1
    n="$3"
    shift 3
    while [ $# -gt 0 ]; do case "$1" in -b | --body) printf '%s' "$2" > "$STATE/var_$n"; shift 2 ;; *) shift ;; esac; done ;;
  secret)
    [ "$2" = set ] || exit 1
    cat > "$STATE/secret_$3" ;;
  repo) case "$*" in *visibility*) cat "$STATE/visibility" ;; *defaultBranchRef*) echo main ;; esac ;;
  workflow) echo "$*" >> "$STATE/workflow" ;;
  run) ;;
  *) exit 1 ;;
esac
EOF
  cat > "$b/stellar" << 'EOF'
#!/usr/bin/env bash
echo "stellar $*" >> "$STATE/calls"
case "$1 $2" in
  "keys address") [ -f "$STATE/key_$3" ] || { echo "error: no identity $3" >&2; exit 1; }; cut -d' ' -f1 "$STATE/key_$3" ;;
  "keys secret") [ -f "$STATE/key_$3" ] || exit 1; cut -d' ' -f2 "$STATE/key_$3" ;;
  "keys generate")
    [ -f "$STATE/key_$3" ] && exit 1
    cp "$STATE/next_key" "$STATE/key_$3"
    case "$*" in *--fund*) [ -f "$STATE/friendbot_down" ] || touch "$STATE/funded_$(cut -d' ' -f1 "$STATE/next_key")" ;; esac
    echo "Key saved; its secret key is $(cut -d' ' -f2 "$STATE/next_key")" ;;
  "tx new")
    src="" line=""
    while [ $# -gt 0 ]; do case "$1" in --source | --source-account) src="$2"; shift 2 ;; --line) line="$2"; shift 2 ;; *) shift ;; esac; done
    a=$(cut -d' ' -f1 "$STATE/key_$src")
    [ "$line" = "USDC:$(cat "$STATE/issuer")" ] && touch "$STATE/trust_$a"
    echo "signed with $(cut -d' ' -f2 "$STATE/key_$src"); tx 0f1e2d" ;;
  *) exit 1 ;;
esac
EOF
  cat > "$b/curl" << 'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "$STATE/calls"
url=""
for a in "$@"; do case "$a" in http*) url="$a" ;; esac; done
case "$url" in
  "https://friendbot.stellar.org/?addr="*) [ -f "$STATE/friendbot_down" ] || touch "$STATE/funded_${url##*=}"; echo '{}' ;;
  https://horizon-testnet.stellar.org/accounts/*)
    a="${url##*/}"
    if [ ! -f "$STATE/funded_$a" ]; then
      echo '{"status": 404}'
    elif [ -f "$STATE/trust_$a" ]; then
      printf '{"balances": [{"balance": "0.0000000", "asset_type": "credit_alphanum4", "asset_code": "USDC", "asset_issuer": "%s"}, {"balance": "10000.0000000", "asset_type": "native"}]}\n' "$(cat "$STATE/issuer")"
    else
      echo '{"balances": [{"balance": "10000.0000000", "asset_type": "native"}]}'
    fi ;;
  *) echo "unexpected URL: $url" >&2; exit 7 ;;
esac
EOF
  chmod +x "$b/gh" "$b/stellar" "$b/curl"
}

new_env() { # a temporary project folder with the helper, the stubs and their state; prints its path
  local d
  d=$(mktemp -d "$TOP/case.XXXXXX")
  mkdir -p "$d/scripts" "$d/testnet" "$d/keeper" "$d/.github/workflows" "$d/state"
  cp "$HERE/keeper-standby-github.sh" "$d/scripts/"
  cp "$ROOT/.github/workflows/keeper-standby.yml" "$d/.github/workflows/"
  echo "USDC_ISSUER=$ISSUER" > "$d/testnet/addr.env"
  printf 'KEEPER_SECRET=%s\nTELEGRAM_BOT_TOKEN="%s"\nTELEGRAM_CHAT_ID=%s\n' "$S_PRIMARY" "$TG_TOKEN" "$TG_CHAT" > "$d/keeper/.env"
  echo "$ISSUER" > "$d/state/issuer"
  echo PRIVATE > "$d/state/visibility"
  echo "$G_PRIMARY $S_PRIMARY" > "$d/state/key_keeper"
  echo "$G_STANDBY $S_STANDBY" > "$d/state/next_key"
  touch "$d/state/funded_$G_PRIMARY"
  stubs "$d"
  guard "$d"
  echo "$d"
}

guard() { # the stubs must be the commands the helper finds, else nothing runs
  local d="$1" c p
  for c in gh stellar curl; do
    p=$(env -i HOME="$d" PATH="$d/.local/bin:$d/.cargo/bin:/usr/local/bin:/usr/bin:/bin" bash -c "command -v $c")
    [ "$p" = "$d/.local/bin/$c" ] || { echo "STOP: '$c' would not be the stub ($p); nothing was run" >&2; exit 2; }
  done
}

OUT="" CODE=0
helper() { # dir, args...: runs the copy with an empty environment and the stubs first; sets OUT and CODE
  local d="$1"
  shift
  OUT=$(cd "$d" && env -i HOME="$d" STATE="$d/state" KEEPER_STANDBY_WAIT_SEC=0 PATH="/usr/local/bin:/usr/bin:/bin" bash scripts/keeper-standby-github.sh "$@" 2>&1)
  CODE=$?
}
expect() { # name, condition (evaluated)
  if eval "$2"; then
    echo "ok   $1"
  else
    echo "FAIL $1"
    printf '%s\n' "$OUT" | sed 's/^/       | /' | head -30
    fails=$((fails + 1))
  fi
}
nothing_secret() { ! grep -qE 'S[A-Z2-7]{55}' <<< "$OUT" && ! grep -qF "$TG_TOKEN" <<< "$OUT"; }
val() { cat "$1/state/$2" 2> /dev/null; }

# --- the first setup, setup again, on / run / status / off ---
d=$(new_env) || exit 2
helper "$d"
expect "no command: the usage, exit 1" '[ "$CODE" = 1 ] && grep -q "keeper-standby-github.sh setup" <<< "$OUT"'
helper "$d" setup
expect "setup: exit 0" '[ "$CODE" = 0 ]'
expect "setup: no key or token on the screen" 'nothing_secret'
expect "setup: the key made on testnet, funded by friendbot" 'grep -q "^stellar keys generate keeper-standby --network testnet --fund" "$d/state/calls"'
expect "setup: KEEPER_STANDBY_SECRET is the standby's secret key, exactly" '[ "$(val "$d" secret_KEEPER_STANDBY_SECRET)" = "$S_STANDBY" ] && [ "$(wc -c < "$d/state/secret_KEEPER_STANDBY_SECRET")" = 56 ]'
expect "setup: PRIMARY_KEEPER from the CLI key \"keeper\"" '[ "$(val "$d" var_PRIMARY_KEEPER)" = "$G_PRIMARY" ]'
expect "setup: STANDBY_RPC_URL, the public default" '[ "$(val "$d" var_STANDBY_RPC_URL)" = https://soroban-testnet.stellar.org ]'
expect "setup: KEEPER_STANDBY=0, still off" '[ "$(val "$d" var_KEEPER_STANDBY)" = 0 ]'
expect "setup: no grace variable without --grace" '[ ! -f "$d/state/var_STANDBY_GRACE_LEDGERS" ]'
expect "setup: the USDC trustline added" '[ -f "$d/state/trust_$G_STANDBY" ] && grep -q "USDC trustline: added" <<< "$OUT"'
expect "setup: Telegram secrets from keeper/.env, without the quotes" '[ "$(val "$d" secret_TELEGRAM_BOT_TOKEN)" = "$TG_TOKEN" ] && [ "$(val "$d" secret_TELEGRAM_CHAT_ID)" = "$TG_CHAT" ]'
expect "setup: the primary's key in keeper/.env goes nowhere" '! grep -qF "$S_PRIMARY" "$d"/state/secret_* "$d"/state/var_*'
helper "$d" setup --grace 6
expect "setup again: exit 0, the key made only once" '[ "$CODE" = 0 ] && [ "$(grep -c "keys generate" "$d/state/calls")" = 1 ]'
expect "setup again: trustline and Telegram secrets kept" 'grep -q "USDC trustline: already there" <<< "$OUT" && grep -q "secret TELEGRAM_BOT_TOKEN: already there" <<< "$OUT"'
expect "setup again: --grace 6 stored, no key on the screen" '[ "$(val "$d" var_STANDBY_GRACE_LEDGERS)" = 6 ] && nothing_secret'
helper "$d" on
expect "on, the workflow not on main yet: KEEPER_STANDBY=1 and a note" '[ "$CODE" = 0 ] && [ "$(val "$d" var_KEEPER_STANDBY)" = 1 ] && grep -q "not on the default branch yet" <<< "$OUT"'
touch "$d/state/on_main"
helper "$d" on
expect "on: the workflow enabled again (GitHub turns it off after 60 idle days in public repositories)" '[ "$CODE" = 0 ] && grep -q "^workflow enable keeper-standby.yml -R tester/iora-code" "$d/state/workflow"'
expect "on, private repository, hourly schedule: no minutes warning" '! grep -q WARNING <<< "$OUT"'
sed -i 's|cron: "41 \* \* \* \*"|cron: "*/5 * * * *"|' "$d/.github/workflows/keeper-standby.yml"
helper "$d" on
expect "on, private repository, every 5 minutes: the minutes warning" 'grep -q "WARNING: tester/iora-code is private" <<< "$OUT"'
helper "$d" run --grace 0
expect "run --grace 0: started with grace=0, and the race drill note" '[ "$CODE" = 0 ] && grep -q "^workflow run keeper-standby.yml -R tester/iora-code -f grace=0" "$d/state/workflow" && grep -q "race drill" <<< "$OUT"'
helper "$d" status
expect "status: exit 0, names the secrets, shows no value" '[ "$CODE" = 0 ] && grep -q "secret KEEPER_STANDBY_SECRET: set" <<< "$OUT" && nothing_secret'
expect "status: the key, its balance and trustline" 'grep -qF "Key keeper-standby: $G_STANDBY, 10000.0000000 XLM, USDC trustline: yes" <<< "$OUT"'
helper "$d" off
expect "off: KEEPER_STANDBY=0" '[ "$CODE" = 0 ] && [ "$(val "$d" var_KEEPER_STANDBY)" = 0 ]'
helper "$d" run
expect "run while off: refused" '[ "$CODE" = 1 ] && grep -q "the standby is off" <<< "$OUT"'

# --- refusals ---
d=$(new_env) || exit 2
helper "$d" on
expect "on before setup: refused, nothing turned on" '[ "$CODE" = 1 ] && [ ! -f "$d/state/var_KEEPER_STANDBY" ]'
helper "$d" setup --primary "$S_PRIMARY"
expect "a secret key given as --primary: refused without showing it" '[ "$CODE" = 1 ] && nothing_secret && [ ! -f "$d/state/secret_KEEPER_STANDBY_SECRET" ]'
helper "$d" setup --rpc "https://rpc.example.com/?apikey=abc"
expect "an RPC address with a key in its query: refused, not shown, not stored" '[ "$CODE" = 1 ] && ! grep -q apikey <<< "$OUT" && [ ! -f "$d/state/var_STANDBY_RPC_URL" ]'
helper "$d" setup --rpc "https://rpc.example.com/0123456789abcdefABCDEF0123/"
expect "an RPC address with a key in its path: refused" '[ "$CODE" = 1 ] && [ ! -f "$d/state/var_STANDBY_RPC_URL" ]'
helper "$d" setup --rpc "http://rpc.example.com"
expect "an RPC address without https: refused" '[ "$CODE" = 1 ]'
helper "$d" setup --grace 12x
expect "--grace 12x: refused" '[ "$CODE" = 1 ]'
helper "$d" setup --rpc
expect "an option without its value: refused, no endless loop" '[ "$CODE" = 1 ]'
helper "$d" on --grace 3
expect "an option \"on\" does not take: refused" '[ "$CODE" = 1 ] && [ ! -f "$d/state/var_KEEPER_STANDBY" ]'
rm "$d/state/key_keeper"
helper "$d" setup
expect "no primary address (no CLI key, no --primary): refused" '[ "$CODE" = 1 ] && grep -q "address is unknown" <<< "$OUT"'
helper "$d" setup --primary "$G_PRIMARY"
expect "setup --primary G...: works without the CLI key" '[ "$CODE" = 0 ] && [ "$(val "$d" var_PRIMARY_KEEPER)" = "$G_PRIMARY" ] && nothing_secret'

d=$(new_env) || exit 2
echo "$G_PRIMARY $S_PRIMARY" > "$d/state/key_keeper-standby"
helper "$d" setup
expect "the standby key is the primary's own: refused, nothing stored" '[ "$CODE" = 1 ] && grep -q "a standby needs a key of its own" <<< "$OUT" && [ ! -f "$d/state/secret_KEEPER_STANDBY_SECRET" ] && nothing_secret'

# --- testnet ---
d=$(new_env) || exit 2
echo "$G_STANDBY $S_STANDBY" > "$d/state/key_keeper-standby"
helper "$d" setup
expect "after a testnet reset: friendbot funds the key again, the trustline comes back" '[ "$CODE" = 0 ] && grep -q "friendbot.stellar.org/?addr=$G_STANDBY" "$d/state/calls" && [ -f "$d/state/trust_$G_STANDBY" ]'
d=$(new_env) || exit 2
touch "$d/state/friendbot_down"
helper "$d" setup
expect "friendbot down: stops before anything goes to GitHub" '[ "$CODE" = 1 ] && grep -q "is not on testnet" <<< "$OUT" && [ ! -f "$d/state/secret_KEEPER_STANDBY_SECRET" ] && nothing_secret'

echo
if [ "$fails" = 0 ]; then
  echo "all cases behaved"
  exit 0
fi
echo "$fails case(s) failed"
exit 1
