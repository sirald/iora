// The "feedback" button in the bottom right corner of every page (landing, app, docs): it opens a small form whose
// message goes to the owner's Telegram through /api/feedback. Kept in a file (not inline) for the site's CSP.
(function () {
  if (window.__ioraFeedback) return;
  window.__ioraFeedback = true;

  var css =
    ".fb-btn{position:fixed;right:16px;bottom:calc(16px + var(--bar, 0px));z-index:60;display:inline-flex;align-items:center;gap:8px;" +
    "height:40px;padding:0 16px 0 14px;border-radius:12px;border:1px solid rgba(255,255,255,.08);background:#1b1b1b;color:#e8e8e8;" +
    "font:600 14px/1 system-ui,-apple-system,'Segoe UI',sans-serif;letter-spacing:.01em;cursor:pointer;box-shadow:0 6px 24px rgba(0,0,0,.28);" +
    "transition:background .15s,transform .15s}" +
    ".fb-btn:hover{background:#242424}.fb-btn:active{transform:translateY(1px)}" +
    ".fb-btn:focus-visible,.fb-panel :focus-visible{outline:2px solid #6f8cff;outline-offset:2px}" +
    ".fb-btn svg{width:16px;height:16px;flex:none}" +
    ".fb-btn[aria-expanded=true]{visibility:hidden}" +
    ".fb-panel{position:fixed;right:16px;bottom:calc(16px + var(--bar, 0px));z-index:61;width:min(340px,calc(100vw - 32px));box-sizing:border-box;" +
    "padding:16px;border-radius:14px;border:1px solid rgba(255,255,255,.08);background:#1b1b1b;color:#e8e8e8;" +
    "font:14px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif;box-shadow:0 12px 40px rgba(0,0,0,.35)}" +
    ".fb-panel[hidden]{display:none}" +
    ".fb-head{display:flex;align-items:center;justify-content:space-between;margin:0 0 10px}" +
    ".fb-head strong{font-size:15px}" +
    ".fb-x{width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:#a3a3a3;font-size:18px;line-height:1;cursor:pointer}" +
    ".fb-x:hover{background:#2a2a2a;color:#e8e8e8}" +
    ".fb-panel label{display:block;margin:0 0 4px;color:#a3a3a3;font-size:12px}" +
    ".fb-panel textarea,.fb-panel input{display:block;width:100%;box-sizing:border-box;margin:0 0 10px;padding:9px 10px;border-radius:9px;" +
    "border:1px solid #333;background:#121212;color:#e8e8e8;font:inherit;font-size:16px}" +
    ".fb-panel textarea{min-height:96px;resize:vertical}" +
    ".fb-panel textarea::placeholder,.fb-panel input::placeholder{color:#6b6b6b}" +
    ".fb-trap{position:absolute!important;left:-9999px!important;width:1px;height:1px;opacity:0}" +
    ".fb-row{display:flex;align-items:center;justify-content:space-between;gap:10px}" +
    ".fb-note{margin:0;color:#a3a3a3;font-size:12px;min-height:1em}" +
    ".fb-note[data-kind=error]{color:#ff8a80}.fb-note[data-kind=ok]{color:#8fe3a0}" +
    ".fb-send{flex:none;height:36px;padding:0 16px;border:0;border-radius:9px;background:#f4f4f4;color:#111;font-family:inherit;font-weight:600;font-size:14px;line-height:1;cursor:pointer}" +
    ".fb-send:disabled{opacity:.5;cursor:default}" +
    "@media (max-width:639px){body:has(.status.show) .fb-btn{opacity:0;pointer-events:none}}" +
    "@media print{.fb-btn,.fb-panel{display:none}}";

  var icon =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.8-.9L3 21l1.9-5.2a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 8.4-8.5h.5a8.5 8.5 0 0 1 8 8z"/></svg>';

  function build() {
    var style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fb-btn";
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-controls", "fb-panel");
    btn.innerHTML = icon + "<span>feedback</span>";

    var panel = document.createElement("form");
    panel.id = "fb-panel";
    panel.className = "fb-panel";
    panel.hidden = true;
    panel.setAttribute("aria-label", "Send feedback");
    panel.noValidate = true;
    panel.innerHTML =
      '<div class="fb-head"><strong>Feedback</strong><button type="button" class="fb-x" aria-label="Close">×</button></div>' +
      '<label for="fb-msg">What works, what doesn’t, what you’d like to see</label>' +
      '<textarea id="fb-msg" name="message" maxlength="1000" required placeholder="Your message"></textarea>' +
      '<label for="fb-contact">X handle or e-mail (optional, if you’d like a reply)</label>' +
      '<input id="fb-contact" name="contact" maxlength="80" autocomplete="off" placeholder="@handle">' +
      '<input class="fb-trap" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">' +
      '<div class="fb-row"><p class="fb-note" role="status" aria-live="polite"></p><button type="submit" class="fb-send">Send</button></div>';

    document.body.appendChild(btn);
    document.body.appendChild(panel);

    var msg = panel.querySelector("#fb-msg");
    var note = panel.querySelector(".fb-note");
    var send = panel.querySelector(".fb-send");
    var say = function (text, kind) {
      note.textContent = text || "";
      if (kind) note.dataset.kind = kind;
      else delete note.dataset.kind;
    };
    var open = function () {
      panel.hidden = false;
      btn.setAttribute("aria-expanded", "true");
      msg.focus();
    };
    var close = function () {
      panel.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      btn.focus();
    };
    btn.addEventListener("click", open);
    panel.querySelector(".fb-x").addEventListener("click", close);
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !panel.hidden) close();
    });
    msg.addEventListener("input", function () {
      if (note.dataset.kind === "error") say("");
    });

    panel.addEventListener("submit", async function (e) {
      e.preventDefault();
      if (msg.value.trim().length < 3) {
        say("Please write a few words first.", "error");
        msg.focus();
        return;
      }
      send.disabled = true;
      say("Sending…");
      var data = {
        message: msg.value,
        contact: panel.elements.contact.value,
        website: panel.elements.website.value,
        page: location.pathname + location.hash,
      };
      try {
        var res = await fetch("/api/feedback", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(data),
        });
        if (res.ok) {
          panel.reset();
          say("Thanks! Your message was sent.", "ok");
        } else if (res.status === 429) say("Too many messages for now. Please try again in a few minutes.", "error");
        else say("Could not send it. Please try again.", "error");
      } catch (err) {
        say("Could not send it. Check your connection and try again.", "error");
      }
      send.disabled = false;
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build);
  else build();
})();
