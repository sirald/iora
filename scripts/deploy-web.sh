#!/usr/bin/env bash
# Publishes the landing page, the app and the beta form function to Vercel.
# Beta sign-ups go to the Telegram bot in keeper/.env; the token is stored in Vercel as a secret environment variable.
#   bash scripts/deploy-web.sh           builds, sets the secret settings on Vercel, publishes
#   bash scripts/deploy-web.sh --check   builds and links only, then lists which secret settings Vercel has (names
#                                        only): nothing is changed on Vercel and nothing is published
# Safety: the Vercel CLI is pinned and always runs with a Linux Node (scripts/vercel-cli.sh); the files go up from a
# private folder of their own, only after its link to the Vercel project is confirmed; the security headers
# (web/vercel.json) and the functions' locked dependencies (web/api-deps) must be there; and when a secret setting
# cannot be set, nothing is published (the live site keeps the settings it was published with).
cd "$(dirname "$0")/.." || exit 1
ROOT=$(pwd)
CHECK=0; [ "${1:-}" = "--check" ] && CHECK=1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
. "$ROOT/scripts/vercel-cli.sh"

bash scripts/build-web.sh --build-only || exit 1

# The files to publish, in a private folder of their own (removed again at the end).
DIR=$(mktemp -d /tmp/iora-deploy.XXXXXX) || { echo "Could not create a folder for the files. Nothing was published."; exit 1; }
trap 'rm -rf "$DIR"' EXIT
[ -f web/vercel.json ] || { echo "web/vercel.json (the security headers) is missing. Nothing was published."; exit 1; }
cp -r web/dist/. "$DIR"/ && cp -r web/api "$DIR"/api && cp web/vercel.json "$DIR"/ \
  || { echo "Could not copy the files to publish. Nothing was published."; exit 1; }
# The beta and faucet functions keep their records in a private Vercel Blob store; the faucet also signs a payment
# with the Stellar SDK. Vercel installs these dependencies for the functions, exactly at the versions of the lock file.
cp web/api-deps/package.json web/api-deps/package-lock.json "$DIR"/ \
  || { echo "web/api-deps (the functions' locked dependencies) is missing. Nothing was published."; exit 1; }

if ! vercel_cli whoami > /dev/null 2>&1; then
  [ "$CHECK" = 1 ] && { echo "Vercel login needed: run without --check once to log in."; exit 1; }
  echo
  echo "Vercel login: open the link below in a browser and approve."
  echo
  vercel_cli login || { echo "Vercel login failed"; exit 1; }
fi

cd "$DIR" || exit 1
# Use the Vercel project named "iora" if it exists, otherwise the older "berthly" project
# (so an empty new project is never created by accident; the domain and settings live in the existing one).
if vercel_cli project inspect iora > /dev/null 2>&1; then PROJ=iora; else PROJ=berthly; fi
echo "Vercel project: $PROJ"
vercel_cli link --yes --project "$PROJ" --cwd "$DIR" > /dev/null 2>&1
# Without a confirmed link "deploy --yes" would create a new project of its own: stop instead.
grep -q '"projectId"' "$DIR/.vercel/project.json" 2>/dev/null \
  || { echo "Could not link the files to the Vercel project $PROJ. Nothing was published."; exit 1; }

SECRETS="TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID IORA_ACCESS_CODES IORA_ALLOWED_WALLETS IORA_ACCESS_SECRET"
if [ "$CHECK" = 1 ]; then
  HAVE=$(vercel_cli env ls production --cwd "$DIR" 2>/dev/null | awk '{print $1}')
  for KEY in $SECRETS; do echo "$HAVE" | grep -qx "$KEY" && echo "  on Vercel: $KEY" || echo "  NOT on Vercel: $KEY"; done
  echo "CHECK DONE: built and linked ($(find "$DIR" -type f -not -path "$DIR/.vercel/*" | wc -l | tr -d ' ') files ready). Nothing was changed on Vercel and nothing was published."
  exit 0
fi

# Sets one secret setting for production. The value goes in on stdin, never on a command line. An empty value
# removes the setting (for example an empty wallet list). A failure is remembered: then nothing is published.
FAILED=""
set_secret() {
  vercel_cli env rm "$1" production --yes --cwd "$DIR" > /dev/null 2>&1
  [ -z "$2" ] && return 0
  printf "%s" "$2" | vercel_cli env add "$1" production --cwd "$DIR" > /dev/null 2>&1 && return 0
  FAILED="$FAILED $1"
  return 1
}

# Pass the Telegram settings to Vercel as secret environment variables.
TG_TOKEN=$(grep -E '^TELEGRAM_BOT_TOKEN=' "$ROOT/keeper/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')
TG_CHAT=$(grep -E '^TELEGRAM_CHAT_ID=' "$ROOT/keeper/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r')
if [ -n "$TG_TOKEN" ] && [ -n "$TG_CHAT" ]; then
  set_secret TELEGRAM_BOT_TOKEN "$TG_TOKEN" && echo "TELEGRAM_BOT_TOKEN set"
  set_secret TELEGRAM_CHAT_ID "$TG_CHAT" && echo "TELEGRAM_CHAT_ID set"
else
  echo "WARNING: no Telegram settings in keeper/.env; the beta form will not work (scripts/setup-telegram.sh)."
fi
unset TG_TOKEN TG_CHAT

# Testnet access list (invite codes, allowed wallets) -> Vercel secret environment variables
[ -f "$ROOT/access.env" ] || (cd "$ROOT" && bash scripts/access.sh list > /dev/null)
acc() { grep -E "^$1=" "$ROOT/access.env" | head -1 | cut -d= -f2- | tr -d '\r'; }
[ -n "$(acc IORA_ACCESS_SECRET)" ] || { echo "access.env has no IORA_ACCESS_SECRET (the gate could not sign tickets). Nothing was published."; exit 1; }
for KEY in IORA_ACCESS_CODES IORA_ALLOWED_WALLETS IORA_ACCESS_SECRET; do
  set_secret "$KEY" "$(acc "$KEY")"
done

if [ -n "$FAILED" ]; then
  echo "PUBLISH STOPPED: these settings could not be set on Vercel:$FAILED"
  echo "Nothing was published: the live site keeps the settings it was published with. Run the same command again."
  exit 1
fi
echo "Testnet access list updated ($(acc IORA_ACCESS_CODES | tr ',' '\n' | sed '/^$/d' | wc -l | tr -d ' ') codes, $(acc IORA_ALLOWED_WALLETS | tr ',' '\n' | sed '/^$/d' | wc -l | tr -d ' ') wallets)."

echo "Publishing..."
# A failed publish must not look like a successful one: stop and show what Vercel said.
if ! OUT=$(vercel_cli deploy --prod --yes --cwd "$DIR" 2>&1); then
  echo "$OUT" | tail -15
  echo
  echo "PUBLISH FAILED: the site was not updated. Run the same command again; if it fails again, the lines above say why."
  exit 1
fi
echo "$OUT" | grep -E "Production|Aliased|Error" | tail -4
URL="https://iorafi.com"

echo
echo "Landing page: $URL"
echo "App:          $URL/app.html"
