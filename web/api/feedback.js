// Vercel serverless function: forwards a feedback message from the site's "feedback" button (a star rating, a topic,
// the message, an optional wallet address and contact) to the owner's Telegram (the beta chat if one is set, else the
// keeper chat). Nothing is stored.
// Required environment variables: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (set by scripts/deploy-web.sh).
// Only posts from our own site (browsers always add the Origin header).
const { validAddress } = require("./_faucet-lib.cjs");

const ORIGINS = /^https:\/\/(iorafi\.com|www\.iorafi\.com|berthly[a-z0-9-]*\.vercel\.app)$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const TOPICS = { general: "General", bug: "Bug", idea: "Feature idea", ux: "UX / design" };
// A Stellar SECRET key (S and 55 more letters/digits). It is never forwarded: refused in the wallet field, cut out of
// the message and the contact.
const SECRET = /S[A-Z2-7]{55}/;
const SECRETS = /S[A-Z2-7]{55}/g;
const CUT = "[secret key removed]";
// Flood protection (per server instance): at most 5 messages per IP in 10 minutes, 40 per hour in total, so a flood
// cannot hit Telegram's rate limit and delay keeper alerts.
const hits = new Map();
let hourStart = 0;
let hourCount = 0;
function limited(ip) {
  const now = Date.now();
  if (now - hourStart > 3600_000) {
    hourStart = now;
    hourCount = 0;
    hits.clear();
  }
  const list = (hits.get(ip) || []).filter((t) => now - t < 600_000);
  if (list.length >= 5 || hourCount >= 40) return true;
  list.push(now);
  hits.set(ip, list);
  hourCount++;
  return false;
}

// Control characters out (new lines kept in the message), at most `max` characters.
const clean = (v, max, lines) =>
  String(v || "")
    .replace(lines ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);
// The same, with any secret key cut out first (before `max` could cut one in half).
const cleanText = (v, max, lines) => clean(String(v || "").replace(SECRETS, CUT), max, lines);

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ ok: false });
  const origin = String(req.headers.origin || "");
  if (!ORIGINS.test(origin)) return res.status(403).json({ ok: false });
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
  if (limited(ip)) return res.status(429).json({ ok: false, error: "too_many" });
  let body = req.body || {};
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ ok: false });
    }
  }
  // Bot trap: real users never see this field.
  if (body.website) return res.status(200).json({ ok: true });

  const message = cleanText(body.message, 1000, true);
  const contact = cleanText(body.contact, 80, false);
  const page = clean(body.page, 60, false).replace(/[^\w/.#-]/g, "");
  if (message.length < 3) return res.status(400).json({ ok: false, error: "empty" });
  const wallet = clean(body.wallet, 60, false).toUpperCase();
  if (SECRET.test(wallet)) return res.status(400).json({ ok: false, error: "secret" });
  // A real Stellar account address (checksum included), or nothing.
  if (wallet && !validAddress(wallet)) return res.status(400).json({ ok: false, error: "wallet" });
  const topic = Object.prototype.hasOwnProperty.call(TOPICS, body.topic) ? TOPICS[body.topic] : TOPICS.general;
  const n = Number(body.rating);
  const rating = Number.isInteger(n) && n >= 1 && n <= 5 ? n : 0;

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_BETA_CHAT_ID || process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return res.status(500).json({ ok: false });

  const stars = rating ? `${"★".repeat(rating)}${"☆".repeat(5 - rating)} ${rating}/5` : "no rating";
  const text =
    `[Iora] Feedback · ${topic} · ${stars}\nPage: ${page || "?"}\nWallet: ${wallet || "(not given)"}\n` +
    `From: ${contact || "(no contact given)"}\n\n${message}`;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    return res.status(r.ok ? 200 : 502).json({ ok: r.ok });
  } catch {
    return res.status(502).json({ ok: false });
  }
};
