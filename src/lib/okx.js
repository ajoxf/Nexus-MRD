/*
 * OKX account margin: the request to make, and how to read the answer.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS AT ALL
 * ---------------------------------------------------------------------------
 * Orient states Total IM on every daily statement, so its margin history rebuilds from
 * files whenever we like. OKX does not. Initial margin is a LIVE figure there — on the
 * screen and over the API, and in none of the exports. The monthly Account Statement is a
 * balance snapshot: assets, closing prices, a total in USD, and no margin anywhere.
 *
 * So OKX's margin history is recorded as it happens or it does not exist. Nothing here can
 * be backfilled and a day missed is missed for good, which is why the snapshot runs on a
 * schedule rather than when somebody remembers.
 *
 * ---------------------------------------------------------------------------
 * NO SECRETS AND NO NETWORK IN THIS FILE
 * ---------------------------------------------------------------------------
 * This builds the string to sign and reads the reply. The signing itself and the request
 * live in api/okx-snapshot.js, server side, because the key must never reach the browser
 * bundle — and because keeping the arithmetic here means it can be checked in plain Node
 * with no key, no network and no mocking.
 *
 * Verified against OKX's own API v5 documentation rather than from memory: the endpoint,
 * the signing recipe, the field spellings and which fields a multi-currency margin account
 * actually gets. Two of those differ from the obvious guess, and both are noted below.
 */

/*
 * The host. NOT www.okx.com, which is the website — the API lives on its own host, and OKX
 * routes some regions elsewhere entirely. Set OKX_HOST when the account is in one of them,
 * because a request to the wrong host does not fail loudly; it answers as though the
 * account were empty.
 */
export const OKX_HOSTS = {
  global: "https://openapi.okx.com",
  us: "https://us.okx.com",       // United States and Australia
  eea: "https://eea.okx.com",     // European Economic Area
};
export const OKX_DEFAULT_HOST = OKX_HOSTS.global;
export const BALANCE_PATH = "/api/v5/account/balance";

/*
 * The timestamp OKX wants: ISO 8601, UTC, to the millisecond — "2020-12-08T09:08:57.715Z".
 * A reading more than 30 seconds from OKX's own clock is rejected (error 50102), so this is
 * the one field worth getting exactly right rather than approximately right.
 */
export const okxTimestamp = (now = new Date()) =>
  (now instanceof Date ? now : new Date(now)).toISOString().replace(/(\.\d{3})?Z$/, (m, ms) => `${ms || ".000"}Z`);

/*
 * The string that gets signed: timestamp + METHOD + requestPath + body.
 *
 * The method is upper case, and for a GET the query string counts as part of the
 * requestPath rather than as a body — OKX's documentation is explicit about that, and
 * signing "/api/v5/account/balance" while requesting "...?ccy=BTC" fails with a signature
 * error that looks exactly like a wrong secret key.
 */
export function prehash({ timestamp, method = "GET", path, body = "" } = {}) {
  return `${timestamp}${String(method).toUpperCase()}${path}${body || ""}`;
}

// The request path for a balance read, with the optional currency filter folded in.
export function balancePath(ccy = "") {
  const list = (Array.isArray(ccy) ? ccy : String(ccy || "").split(","))
    .map((c) => String(c || "").trim().toUpperCase()).filter(Boolean);
  return list.length ? `${BALANCE_PATH}?ccy=${list.join(",")}` : BALANCE_PATH;
}

/* ------------------------------------------------------------------ *
 * Reading the answer
 * ------------------------------------------------------------------ */

/*
 * A figure, or null — and emphatically NOT zero when OKX said nothing.
 *
 * THIS IS THE DANGEROUS ONE. OKX returns every number as a string, and returns "" for a
 * field that does not apply to the account's mode. Its own sample reply carries
 * mgnRatio: "" and ordFroz: "" next to imr: "0". Read "" as 0 and an account with no margin
 * figure reports 0 initial margin — which is 100% unutilized margin, in green, on a risk
 * screen. A missing figure has to stay missing all the way to the page.
 */
export function num(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export class OkxError extends Error {
  constructor(message, { code = null, status = null } = {}) {
    super(message);
    this.name = "OkxError";
    this.code = code;
    this.status = status;
  }
}

/*
 * OKX answers with HTTP 200 and an error inside the body, so the body is the only thing
 * worth believing. Success is the string "0" — not the number 0, and not merely "no
 * message".
 */
export function readBalance(payload) {
  const body = typeof payload === "string" ? safeJson(payload) : payload;
  if (!body || typeof body !== "object") throw new OkxError("OKX sent something that isn't a reply.");
  const code = String(body.code ?? "");
  if (code !== "0") {
    throw new OkxError(okxMessage(code, body.msg), { code });
  }
  const account = Array.isArray(body.data) ? body.data[0] : null;
  if (!account) throw new OkxError("OKX replied successfully but with no account in it.", { code });

  return {
    // What margin is measured against. totalEq is every asset at face value; adjEq is that
    // less the haircut OKX applies to non-stablecoin collateral, and adjEq is the one OKX
    // itself uses — so it is the one the ratios here use.
    totalEq: num(account.totalEq),
    adjEq: num(account.adjEq),
    imr: num(account.imr),
    mmr: num(account.mmr),
    // OKX's own ratio, kept as stated rather than recomputed. See marginRatioNote().
    mgnRatio: num(account.mgnRatio),
    // Account level. Note the spelling: ordFroz here, ordFrozen inside details[].
    ordFroz: num(account.ordFroz),
    availEq: num(account.availEq),
    isoEq: num(account.isoEq),
    upl: num(account.upl),
    notionalUsd: num(account.notionalUsd),
    uTime: okxTime(account.uTime),
    raw: account,
  };
}

const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

// OKX's uTime is milliseconds since the epoch, as a string.
export function okxTime(v) {
  const n = num(v);
  if (n === null) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/*
 * The handful of OKX error codes worth saying something human about. Anything else is
 * passed through with its code, because a number somebody can search for beats a guess.
 */
export function okxMessage(code, msg) {
  const said = String(msg || "").trim();
  const known = {
    "50102": "OKX rejected the request's timestamp — the server's clock is more than 30 seconds from OKX's.",
    "50011": "OKX is rate limiting this key. The snapshot will try again on its next run.",
    "50113": "OKX did not accept the signature. Check the API secret and passphrase, and that the key has not been revoked.",
    "50114": "OKX did not accept the passphrase for this key.",
    "50101": "That API key does not belong to this OKX environment — check it is a live key, not a demo one.",
    "50100": "The OKX API is in demo mode for this key.",
  };
  const base = known[String(code)] || (said ? `OKX refused the request: ${said}` : "OKX refused the request.");
  return code ? `${base} (code ${code})` : base;
}

/* ------------------------------------------------------------------ *
 * What the figures mean
 * ------------------------------------------------------------------ */

/*
 * Unutilized margin: the share of what the account is measured on that is NOT already
 * committed to open positions.
 *
 *     (adjEq - imr) / adjEq
 *
 * Null rather than a number whenever either side is missing, so a gap shows as a gap. Note
 * imr === 0 is a real answer — nothing open, everything free — while imr === null means
 * OKX did not say, and those two must not render alike.
 */
export function unutilizedMargin(snap) {
  const eq = snap?.adjEq ?? null, im = snap?.imr ?? null;
  if (eq === null || im === null || eq <= 0) return null;
  const free = eq - im;
  return { amount: +free.toFixed(2), pct: +(free / eq).toFixed(6) };
}

/*
 * TNE / IM, the ratio the rest of the platform speaks in, so OKX can sit in the same column
 * as Orient and MT5. Infinite margin on an empty book is not a number: null.
 */
export function tneOverIm(snap) {
  const eq = snap?.adjEq ?? null, im = snap?.imr ?? null;
  if (eq === null || im === null || im <= 0) return null;
  return +(eq / im).toFixed(4);
}

/*
 * Why OKX's own margin ratio is not the same thing, kept next to the code that reports it.
 *
 * OKX defines mgnRatio = adjEq / mmr — MAINTENANCE margin, which measures distance to
 * liquidation. Unutilized margin is about INITIAL margin, which measures room to put a new
 * trade on. An account can show a comfortable margin ratio and have almost no free margin,
 * and reading one as the other is how a screen reassures somebody about the wrong thing.
 */
export const marginRatioNote =
  "OKX's margin ratio is adjusted equity ÷ maintenance margin — distance to liquidation. Unutilized margin is measured against initial margin, which is room to open. They are different questions.";

// What goes in the database. Field names match supabase/migrations/0014_okx_snapshots.sql.
export function toSnapshotRow(snap, { userId, source = "api", takenAt = new Date() } = {}) {
  return {
    user_id: userId,
    taken_at: (takenAt instanceof Date ? takenAt : new Date(takenAt)).toISOString(),
    u_time: snap?.uTime ?? null,
    total_eq: snap?.totalEq ?? null,
    adj_eq: snap?.adjEq ?? null,
    imr: snap?.imr ?? null,
    mmr: snap?.mmr ?? null,
    mgn_ratio: snap?.mgnRatio ?? null,
    ord_froz: snap?.ordFroz ?? null,
    source,
    raw: snap?.raw ?? null,
  };
}

/* ------------------------------------------------------------------ *
 * Reading the stored snapshots back
 * ------------------------------------------------------------------ */

// A database row (snake_case, numerics) back into the shape the rest of this file speaks.
export const fromSnapshotRow = (r) => ({
  id: r?.id ?? null,
  takenAt: r?.taken_at ?? null,
  uTime: r?.u_time ?? null,
  totalEq: num(r?.total_eq),
  adjEq: num(r?.adj_eq),
  imr: num(r?.imr),
  mmr: num(r?.mmr),
  mgnRatio: num(r?.mgn_ratio),
  ordFroz: num(r?.ord_froz),
  source: r?.source || "api",
});

const dayOf = (iso) => (iso ? String(iso).slice(0, 10) : null);

/*
 * The snapshots gathered into days, each day keeping BOTH its last reading and its worst.
 *
 * The worst is the point of recording more than once: a day that ended comfortably can have
 * passed through 40% unutilized at lunchtime, and that is the reading somebody goes looking
 * for after the event. Showing only the close would quietly hide it — and the close is the
 * only thing a once-a-day cron can ever see, which is why "Record now" exists at all.
 */
export function dailySeries(rows) {
  const byDay = new Map();
  for (const r of rows || []) {
    const snap = r && r.taken_at !== undefined ? fromSnapshotRow(r) : r;
    const d = dayOf(snap?.takenAt);
    if (!d) continue;
    const seen = byDay.get(d) || { d, close: null, low: null, readings: 0 };
    seen.readings += 1;
    // Last by time, not last in the array: the rows may arrive in any order.
    if (!seen.close || String(snap.takenAt) >= String(seen.close.takenAt)) seen.close = snap;
    const pct = unutilizedMargin(snap)?.pct;
    const lowPct = seen.low ? unutilizedMargin(seen.low)?.pct : null;
    // A day whose readings have no margin figure has no low to report, only a close.
    if (pct !== undefined && pct !== null && (lowPct === undefined || lowPct === null || pct < lowPct)) seen.low = snap;
    byDay.set(d, seen);
  }
  return [...byDay.values()].sort((a, b) => b.d.localeCompare(a.d));
}

/*
 * The headline figures. `staleHours` says how old the newest reading is, because a margin
 * number that stopped updating looks exactly like a margin number that stopped moving.
 */
export function summarise(rows, { now = new Date() } = {}) {
  const days = dailySeries(rows);
  if (!days.length) return { days: 0, latest: null, unutilized: null, lowest: null, staleHours: null };
  const latest = days[0].close;
  const withPct = days.map((x) => ({ d: x.d, snap: x.low || x.close, pct: unutilizedMargin(x.low || x.close)?.pct ?? null }))
    .filter((x) => x.pct !== null);
  const lowest = withPct.length ? withPct.reduce((a, b) => (b.pct < a.pct ? b : a)) : null;
  const ms = latest?.takenAt ? (now instanceof Date ? now : new Date(now)) - new Date(latest.takenAt) : null;
  return {
    days: days.length,
    latest,
    unutilized: unutilizedMargin(latest),
    tneOverIm: tneOverIm(latest),
    lowest: lowest ? { date: lowest.d, pct: lowest.pct } : null,
    staleHours: ms === null || Number.isNaN(ms) ? null : +(ms / 3600000).toFixed(1),
  };
}

/*
 * How a reading should be labelled. An estimate must never be able to pass for OKX's own
 * figure, and under multi-currency margin it is wrong in a known direction: OKX offsets
 * across currencies, a per-position sum does not, so the estimate OVERSTATES initial margin
 * and therefore understates free margin. Conservative, but not the truth.
 */
export const SOURCES = {
  api: { label: "API", tone: "ok", note: "OKX's own figure, read from the account." },
  manual: { label: "manual", tone: "dim", note: "Typed in from the OKX screen." },
  estimated: { label: "estimated", tone: "dim", note: "Reconstructed from fills and configured leverage. Under multi-currency margin this overstates initial margin, so it understates free margin." },
};
export const sourceOf = (s) => SOURCES[s] || SOURCES.manual;
