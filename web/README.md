# Iora website and app

The site at https://iorafi.com: the landing page (`public/index.html`), the app (`app.html`, `src/`) and the docs page
(`docs.html`), built with Vite, plus a few serverless functions (`api/`) for the testnet gate, the test USDC faucet,
the old-test-USDC exchange, order history and the feedback form.

Testnet only. The app builds transactions; the user's wallet signs them. Nothing here can move funds without that
signature, and the contracts can be used without this site ([Failure modes](../docs/FAILURE-MODES.md)).

## Run it locally

Requirements: Node 20 or newer.

```bash
cd web
cp env.example .env.local      # public testnet addresses; no secrets
npm ci --ignore-scripts
npm run dev                    # http://localhost:5173 (landing) and /app.html (app)
npm test                       # unit tests (node --test)
```

`dev.sh` is the script the project uses itself; it builds `.env.local` from the project's own testnet files, which
are not in this repository. `env.example` holds the same public values.

## Serverless functions

`api/*.js` run on Vercel. They read their secrets from environment variables set on the server, never from the code:

| Variable | Used by | What it is |
|---|---|---|
| `IORA_ACCESS_SECRET` | `access.js`, `faucet.js`, `convert.js` | Signs the testnet gate's access tickets |
| `IORA_ACCESS_CODES`, `IORA_ALLOWED_WALLETS` | `access.js` | Invite codes and allowed wallets of the testnet beta |
| `FAUCET_SECRET` | `faucet.js`, `convert.js` | The testnet faucet account's key |
| `BLOB_READ_WRITE_TOKEN` | `faucet.js`, `convert.js` | Vercel storage for the once-a-day and per-wallet limits |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_BETA_CHAT_ID` | `feedback.js`, `beta.js` | Where feedback and beta sign-ups are sent |

The invite gate is an entry gate for the beta, not a security boundary: the contracts are public.

## Security

Report problems privately to hello@iorafi.com with the subject "Security"; see [SECURITY.md](../docs/SECURITY.md).
