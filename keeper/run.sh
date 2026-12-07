#!/usr/bin/env bash
# Runs the keeper. The secret key is read from the Stellar CLI and never written anywhere.
#   bash keeper/run.sh            runs continuously (Ctrl+C to stop)
#   bash keeper/run.sh --once     scans once
cd "$(dirname "$0")" || exit 1
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

if [ ! -d node_modules/@stellar/stellar-sdk ]; then
  echo "Installing dependencies..."
  # Exactly the versions in the lock file and no install scripts (the keeper's dependencies need none); no fallback to
  # "npm install", which could pick newer versions. The keeper key is in this process's environment right after.
  npm ci --ignore-scripts --no-audit --no-fund > /dev/null 2>&1 || { echo "npm ci failed (is keeper/package-lock.json there?)"; exit 1; }
fi

# A second keeper with the same key is refused by keeper.js itself (lock file keeper/keeper.lock holding its PID;
# a stale lock from a dead process is taken over). No flock needed, so this works on Linux and Windows alike.

SECRET=""
for c in "stellar keys secret keeper" "stellar keys show keeper"; do
  S=$($c 2>/dev/null | grep -oE 'S[A-Z2-7]{55}' | head -1)
  [ -n "$S" ] && { SECRET="$S"; break; }
done
[ -z "$SECRET" ] && { echo "could not read the keeper secret key"; exit 1; }

KEEPER_SECRET="$SECRET" exec node keeper.js "$@"
