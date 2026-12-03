// Vercel serverless function: forwards a feedback message from the site's "feedback" button to the owner's Telegram
// (the beta chat if one is set, else the keeper chat). Nothing is stored.
// Required environment variables: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (set by scripts/deploy-web.sh).
// Only posts from our own site (browsers always add the Origin header).
const ORIGINS = /^https:\/\/(iorafi\.com|www\.iorafi\.com|berthly[a-z0-9-]*\.vercel\.app)$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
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

  const message = clean(body.message, 1000, true);
  const contact = clean(body.contact, 80, false);
  const page = clean(body.page, 60, false).replace(/[^\w/.#-]/g, "");
  if (message.length < 3) return res.status(400).json({ ok: false, error: "empty" });

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_BETA_CHAT_ID || process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return res.status(500).json({ ok: false });

  const text = `[Iora] Feedback\nPage: ${page || "?"}\nFrom: ${contact || "(no contact given)"}\n\n${message}`;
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
