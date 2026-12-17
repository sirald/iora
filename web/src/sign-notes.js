// What every order's summary says before the owner signs, in the app and in docs/INCIDENT-RESPONSE.md alike.
// A limit order promises its limit, not the market's best price; the guardian's pause (the kill switch) stops new
// vaults and new orders only, so orders already open can still fill.
export const LIMIT_NOTE =
  "A limit order guarantees your limit price or better, not the best price on the market: it fills at the first price that reaches your limit, even if the market moves further afterwards.";
export const PAUSE_NOTE =
  "If Iora pauses the contracts (the emergency stop), new vaults and new orders are blocked, but orders already open can still fill. Cancel an order to be sure it does not.";
export const SIGN_NOTES = [LIMIT_NOTE, PAUSE_NOTE];

/** The summary's list items: what the order does, then the two notes every order carries. */
export const withSignNotes = (items) => [...items, ...SIGN_NOTES.map((t) => `<span class="muted">${t}</span>`)];
