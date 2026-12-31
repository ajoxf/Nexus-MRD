import React, { useState, useEffect, useMemo, useRef, useCallback, createContext, useContext, Fragment } from "react";
import { db, isRemote, auth, isDemo, resetDemo } from "./lib/db.js";
import { computeBook, withCommission } from "./lib/positions.js";
import { settleOf, instrumentOf } from "./lib/brokerFeed.js";
import { feedsFor, pnlAt, fillsPlAt, chargesFor } from "./lib/statementBook.js";
import { CATEGORIES, unitemisedNote } from "./lib/charges.js";
import { closedKey, closedTotals, closedCsv, closedFileName, filterLabel, closedPrintHtml } from "./lib/closedExport.js";
import { buildBackup, backupZip, backupName, readBackupFile, restorePlan, backupSummary } from "./lib/backup.js";
import { checkRules, replay, replayCsv, shortName, RISK_DEFAULTS, tradingDaysBetween } from "./lib/riskRules.js";
import { flattenPlan, planFills, planPnl } from "./lib/flatten.js";
import { openStatementZip, mergeStatements, filesFromEntries, toStored, fromStored, openMonthlyPdf, isMonthly, MONTHLY_FILE } from "./lib/statements.js";
import { GMAIL_SCOPE, statementQuery, wantedMessages, listMessageIds, messageHeads, fetchAttachment } from "./lib/gmail.js";
import { googleConfigured, requestGmailToken } from "./lib/googleAuth.js";
import { dealsAgainstFills, readMonthlyStatement, checkMonthly, tieToDaily, restoreLines, isGstInvoice, readGstInvoice, checkGst, tieGst, checkMonthlyFamily } from "./lib/monthly.js";
import { spreadsFromLots } from "./lib/statementSpreads.js";
import { readTradeConfirmations, isTradeConfirmation, uniqueTrades, spreadBook, checkHistory } from "./lib/spreadHistory.js";
import { matchFills } from "./lib/fillMatch.js";
import { readFinancialSummary, checkAccount, checkFamily, mainAccount, checkCarryOver, isFinancialSummary, TOL, readOpenPositions, positionsOf, checkPositionsAgainstSummary, isOpenPosition, groupAccountOf, plainAccount } from "./lib/orient.js";
import Papa from "papaparse";
import { runScenario, breakingMove } from "./lib/scenario.js";
import { legKey } from "./lib/spreads.js";
import { isOptionSymbol } from "./lib/options.js";
import { expiryState, formatExpiry, expiringRows, contractFor, orientExpiries } from "./lib/expiry.js";
import { applyOrder, moveTo, moveBy, isCustomised } from "./lib/layout.js";
import { accessState, hasAccess, daysLeft, LOCKED_COPY } from "./lib/access.js";
import { normaliseCode, looksLikeCode, CODE_REFUSAL_COPY } from "./lib/codes.js";
import { normaliseRef, looksLikeRef, refStillValid, describeTerms } from "./lib/affiliates.js";
import { authErrorCopy } from "./lib/auth-errors.js";
import { reconstructionDays, buildSeries, snapshotRows, mergeSnapshot, endOfDay, dayKey, METRICS, valueOf, realizedByDay, winLossByDay, tradedByDay, dayProducts, dailyRows, dailyCsv } from "./lib/history.js";
import { FIELDS, parseCsvFile, parsePastedText, mappingFor, rowsToFills, classifyFills, estimateSizes, ORIENT_TEMPLATE_CSV, MT5_TEMPLATE_CSV } from "./lib/csv.js";
import { defaultSize, sizeOf } from "./lib/contracts.js";
import { spreadsAcross, summarise as mt5Summarise, legMargin, spreadMargin, peakMargin, instrumentsIn } from "./lib/mt5Spreads.js";
import { openMt5File, toStoredMt5, fromStoredMt5, fundsOf, fillsFromMt5Report, statedProfit, mt5BrokerId, mt5BrokerName } from "./lib/mt5Report.js";
import { summaryRows, monthsIn } from "./lib/cumulative.js";
import { accountSources, needsAccountNumbers, kindMeta, KINDS } from "./lib/accountKinds.js";
import { looksLikeLoginId, normaliseLoginId, lockState, contactEmailOf } from "./lib/logins.js";

// ---------- defaults ----------
const ORIENT_PRODUCTS = {
  BZ_CL: { size: 1000, margin: 2500, lev: "", note: "Brent/WTI spread" },
  HO_CL: { size: 1000, margin: 35700, lev: "", note: "Heating oil crack" },
  CL_CL: { size: 1000, margin: 3483, lev: "", note: "WTI calendar spread" },
};
/*
 * A NEW ACCOUNT HAS NO MONEY IN IT UNTIL SOMEBODY SAYS SO.
 *
 * Capital deployed is typed in by a person; nothing reads a balance from a broker. So a
 * default of anything but zero is an invented figure presented as fact, and every number
 * resting on it — total net equity, TNE/IM, room to call, return on capital — inherits the
 * invention. A client signing in for the first time was shown $600,000 they did not have.
 *
 * Zero is the honest starting point: the screens read "—" rather than a wrong number, and
 * the moment there are fills against an account with no funds recorded, the warnings panel
 * says so in as many words.
 */
const NEW_BROKER = { method: "leverage", leverage: 100, capital: 0, callRatio: 100, stopRatio: 50, currency: "USD", products: {} };
const DEFAULT_SETTINGS = {
  limits: { minRatio: 200, maxRiskPct: 2, dailyLossPct: 5, maxTrades: 10, includeRealized: true },
  brokers: [
    { id: "orient", name: "Orient", method: "fixed", leverage: 100, capital: 0, callRatio: 100, stopRatio: 50, currency: "USD", products: ORIENT_PRODUCTS },
    { id: "mt5", name: "MT5", method: "leverage", leverage: 100, capital: 0, callRatio: 100, stopRatio: 50, currency: "USD", products: {} },
  ],
  marks: {},
  view: "all",
  scenario: { target: "min", defV: 5, defUnit: "%", moves: {}, openOnly: true },
  /*
   * Trades held as two or more legs, often one leg per broker account. Empty by default and
   * only ever filled in by the trader: see lib/spreads.js for why nothing is paired
   * automatically. A spread changes no margin figure — it answers what the trade can cost.
   */
  spreads: [],
  /*
   * Display preferences. Nothing here changes a number — only whether it is on screen.
   * Kept apart from `limits` and `scenario` for exactly that reason: a preference must
   * never be mistaken for a risk setting, in the code or by whoever reads it next.
   */
  prefs: { hideFigures: false },
  cash: [],
  statement: {},
  // One row per broker account per day, written live. See lib/history.js.
  history: [],
};
const LEVERAGES = [10, 20, 25, 30, 50, 100, 200, 300, 400, 500];

/*
 * Display preferences, with the two short-lived keys that preceded them folded in.
 *
 * `hideClosedSummary` and `hideTopFigures` were separate for a day. One control that puts
 * every figure away, reachable from any tab, is what was actually wanted — so either of
 * the old keys being set means the figures were meant to be hidden.
 */
function migratePrefs(D, prefs) {
  const p = prefs || {};
  const legacy = p.hideClosedSummary || p.hideTopFigures;
  return { ...D.prefs, ...p, hideFigures: p.hideFigures ?? Boolean(legacy) };
}

// Upgrades settings saved by earlier versions (one account) to broker accounts.
function migrate(s) {
  const D = DEFAULT_SETTINGS;
  if (!s) return JSON.parse(JSON.stringify(D));
  // Accounts stored before currencies existed were all in dollars, which is what the
  // figures in them mean — so USD is a statement about the data, not a default.
  const withCurrency = (list) => list.map((b) => ({ ...b, currency: b.currency || "USD" }));
  if (s.brokers) return { limits: { ...D.limits, ...s.limits }, brokers: withCurrency(s.brokers), marks: s.marks || {}, view: s.view || "all", scenario: { ...D.scenario, ...(s.scenario || {}) }, spreads: s.spreads || [], prefs: migratePrefs(D, s.prefs), cash: s.cash || [], statement: s.statement || {}, history: s.history || [] };
  const A = s.account || {};
  return {
    limits: { ...D.limits, ...Object.fromEntries(Object.entries(A).filter(([k]) => k in D.limits)) },
    brokers: [{ id: "default", name: A.broker || "Main account", method: A.method || "fixed", leverage: A.leverage || 100, capital: A.capital ?? 500000, callRatio: A.callRatio ?? 100, stopRatio: A.stopRatio ?? 50, currency: "USD", products: s.products || ORIENT_PRODUCTS }],
    marks: Object.fromEntries(Object.entries(s.marks || {}).map(([p, v]) => [`default|${p}`, v])),
    view: "all",
    scenario: { ...D.scenario },
    spreads: [],
    prefs: { ...D.prefs },
    cash: [],
    statement: {},
    history: [],
  };
}

// ---------- helpers ----------
const n = (v) => (v === "" || v === null || v === undefined || isNaN(+v) ? 0 : +v);
const has = (v) => v !== "" && v !== null && v !== undefined && !isNaN(+v);
/*
 * Money, in the currency of whatever account is on screen.
 *
 * DISPLAY.cur is set once per render by Tracker, from the selected account. It is a module
 * variable rather than a prop because money() is called at 103 sites across 22 components,
 * and threading a currency through all of them is 103 chances to miss one — a missed one
 * shows a rupee figure with a dollar sign on it, silently, which is the exact failure this
 * is here to prevent. There is one Tracker, it writes this in its own body before any
 * child renders, and nothing else ever writes it.
 *
 * Mixing currencies in one figure is not a formatting problem and is not solved here: see
 * `mixedCurrency` below, which removes the combined view rather than mis-labelling it.
 */
const DISPLAY = { cur: "USD" };
const SYMBOLS = { USD: "$", INR: "₹", EUR: "€", GBP: "£", JPY: "¥", AUD: "A$", CAD: "C$", CHF: "CHF ", SGD: "S$", AED: "AED ", HKD: "HK$", CNY: "CN¥" };
const symbolFor = (cur) => SYMBOLS[cur] || (cur ? `${cur} ` : "$");
const money = (v, cur = DISPLAY.cur) =>
  v === null || v === undefined || !isFinite(v)
    ? "—"
    : (v < 0 ? "-" : "") + symbolFor(cur) + Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 0 });
const signed = (v, cur = DISPLAY.cur) => (v === null || v === undefined || !isFinite(v) ? "—" : (v > 0 ? "+" : "") + money(v, cur));

/*
 * Do these accounts use more than one currency?
 *
 * When they do there is no honest "all brokers" figure: adding rupees to dollars produces
 * a number that looks authoritative and means nothing, and somebody could size a position
 * on it. Rather than suppress that figure in the dozens of places it appears, the combined
 * view itself is withdrawn — one rule instead of dozens of exceptions.
 */
const currenciesOf = (brokers) => [...new Set((brokers || []).map((b) => b.currency || "USD"))];
const mixedCurrency = (brokers) => currenciesOf(brokers).length > 1;
const pct = (v) => (isFinite(v) ? (v * 100).toFixed(1) + "%" : "—");
const ratioTxt = (r) => (isFinite(r) ? (r * 100).toFixed(0) + "%" : "—");
const px = (v) => (isFinite(v) ? (+v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 5 }) : "—");
const qty = (v) => String(+(+v).toFixed(4));
// Holding time in the unit a trader would say it in: minutes, hours, then days.
const holdTxt = (h) => {
  if (h === null || !isFinite(h)) return "—";
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 24) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} d`;
};
const dt = (s) => new Date(s).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const isToday = (s) => new Date(s).toDateString() === new Date().toDateString();
const pc = (v) => (v >= 0 ? "ok" : "bad");
const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);
const basis = (b) => (b.method === "leverage" ? `Leverage 1:${n(b.leverage)}` : "Broker margin / lot");

// How closing fills are matched: explicit setting, else FIFO for futures brokers, average for leverage (MT5) accounts.
const matchOf = (b) => b?.match || (b?.method === "leverage" ? "average" : "fifo");
const MATCH_LABEL = { fifo: "FIFO", lifo: "LIFO", average: "average price" };
const matchLabel = (b) => MATCH_LABEL[matchOf(b)] || matchOf(b);
/*
 * LIFO moves money between realized and unrealized; it cannot move the two added together, so
 * net equity is the same under FIFO and LIFO — as long as realized P&L is being counted into
 * equity. With "Add realized P&L to equity" switched off, equity is capital plus unrealized,
 * and unrealized is precisely the half that moves. The trader is told where it applies rather
 * than being stopped: the combination is legitimate, it just must not be a surprise.
 */
const lifoEquityWarning = (b, acc, includeRealized) =>
  matchOf(b) === "lifo" && !includeRealized && !acc?.fund?.fromLedger;

// Downloads every fill as CSV (used as a backup before deleting anything).
/** Hand the browser a file. One place, so every export behaves the same way. */
function saveCsv(text, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = name;
  a.click();
}

/*
 * Hand the browser a document to print, which is how a PDF is made here.
 *
 * No PDF library: the browser already has a typesetter that handles page breaks, repeating
 * table headings and the paper the trader actually uses, and shipping several hundred
 * kilobytes to everyone so one button can produce a worse A4 is a poor trade.
 *
 * Returns false when a popup blocker stopped it, so the caller can say so rather than
 * leaving somebody pressing a button that appears to do nothing.
 */
function printDocument(html) {
  const w = window.open("", "_blank", "width=1024,height=768");
  if (!w) return false;
  w.document.open();
  w.document.write(html);
  w.document.close();
  // A moment to lay out before the dialog opens, or the first page can measure wrong.
  const go = () => { try { w.focus(); w.print(); } catch { /* the window was closed */ } };
  if (w.document.readyState === "complete") setTimeout(go, 250);
  else w.addEventListener("load", () => setTimeout(go, 150), { once: true });
  return true;
}

function downloadBackup(fills, brokers, label = "all") {
  const bname = (id) => brokers.find((b) => b.id === id)?.name || id;
  const esc = (v) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ""));
  const lines = ["Date,Broker,Symbol,Side,Qty,Price,Fee,Fill ID,Position,Account,Source"];
  [...fills].sort((a, b) => new Date(a.ts) - new Date(b.ts)).forEach((x) => lines.push([x.ts, bname(x.broker), x.product, x.side, +x.qty, +x.price, +x.fee || 0, x.ref, x.position || "", x.account || "", x.source || ""].map(esc).join(",")));
  saveCsv(lines.join("\n"), `nexus_backup_${label}_${new Date().toISOString().slice(0, 10)}.csv`);
}
// Asks once — offering the backup in the same breath — then runs the delete.
async function safeDelete({ fills, brokers, label, what, run, ask }) {
  if (!fills.length) return false;
  const n = fills.length;
  const { ok, checked } = await ask({
    title: `Delete ${what}?`,
    body: `${n} fill${n === 1 ? "" : "s"} will be removed. Positions, closed trades and P&L are worked out from these fills, so they will change.`,
    detail: "This cannot be undone from inside Nexus. The backup is a CSV you can import again.",
    checkbox: { label: "Download a CSV backup first", defaultChecked: true },
    confirmLabel: `Delete ${n} fill${n === 1 ? "" : "s"}`,
    tone: "danger",
  });
  if (!ok) return false;
  if (checked) downloadBackup(fills, brokers, label);
  await run();
  return true;
}

// Funding per account: if the ledger has entries for an account, its equity base is net deposits;
// otherwise the Capital typed in Settings is used (older setups).
export const CHARGE_TYPES = ["Market data", "Platform / technology", "Exchange & clearing fees", "Commission (not in fills)", "Interest", "Other"];
// Number of monthly charges from the start date up to today (or the stop date): the start month counts once.
function monthsCharged(c, now = new Date()) {
  const s = new Date(c.ts), e = c.endTs ? new Date(Math.min(new Date(c.endTs), now)) : now;
  if (e < s) return 0;
  return (e.getFullYear() - s.getFullYear()) * 12 + (e.getMonth() - s.getMonth()) + (e.getDate() >= s.getDate() ? 1 : 0);
}
const chargeTotal = (c, now = new Date()) => n(c.amount) * (c.recurring === "monthly" ? monthsCharged(c, now) : 1);

// Funding per account: deposits − withdrawals is the equity base once the ledger has entries
// (otherwise the Capital typed in Settings). Charges (market data, platform…) reduce equity separately.
function funding(settings, brokerId, now = new Date()) {
  const list = (settings.cash || []).filter((c) => c.broker === brokerId);
  const dep = sum(list.filter((c) => c.type === "deposit"), (c) => n(c.amount));
  const wd = sum(list.filter((c) => c.type === "withdrawal"), (c) => n(c.amount));
  const charges = sum(list.filter((c) => c.type === "charge"), (c) => chargeTotal(c, now));
  const moneyMoves = list.filter((c) => c.type !== "charge").length > 0;
  const b = settings.brokers.find((x) => x.id === brokerId);
  return { list, dep, wd, charges, net: dep - wd, fromLedger: moneyMoves, base: moneyMoves ? dep - wd : n(b?.capital) };
}

function portfolio(fills, settings, now = new Date(), feeds = {}) {
  const { limits: L, brokers: B, marks: M } = settings;
  const byId = Object.fromEntries(B.map((b) => [b.id, b]));
  const book = computeBook(withCommission(fills, byId), (b, p) => sizeOf(byId[b]?.products?.[p], p), (b) => matchOf(byId[b]));
  const minR = n(L.minRatio) / 100;

  const rows = book.open.map((p) => {
    const br = byId[p.broker] || { method: "fixed", products: {}, name: p.broker };
    const spec = br.products?.[p.product] || {};
    const key = `${p.broker}|${p.product}`;
    const dir = p.side === "Long" ? 1 : -1;
    /*
     * The price. With the broker's statements behind the account, a contract (or spread, from
     * its legs) is at the latest settlement; a typed price wins only if it was typed after that
     * statement — the next statement clears it. Without statements, as before: typed, else entry.
     */
    const feed = feeds[p.broker];
    const typed = has(M[key]?.price);
    const settle = feed ? settleOf(p.product, feed.settles) : null;
    const typedFresh = typed && (settle === null || (M[key].priceTs && M[key].priceTs > feed.closeTs));
    const mark = typedFresh ? n(M[key].price) : settle !== null ? settle : p.avg;
    const markSource = typedFresh ? "typed" : settle !== null ? "settle" : "entry";
    const stop = M[key]?.stop, hasStop = has(stop);
    const size = sizeOf(spec, p.product);
    const lev = n(spec.lev) || n(br.leverage) || 1;
    // Margin per lot: learned from the broker's statements for the kind of spread, else as typed.
    const kind = feed?.imPer ? instrumentOf(p.product)?.kind : null;
    const learned = kind && feed.imPer[kind] !== undefined ? feed.imPer[kind] : null;
    const im = learned !== null ? learned * p.lots : br.method === "leverage" ? (Math.abs(p.avg) * size * p.lots) / lev : n(spec.margin) * p.lots;
    const upnl = dir * (mark - p.avg) * size * p.lots;
    const risk = hasStop ? Math.max(0, dir * (mark - n(stop))) * size * p.lots : null;
    /*
     * A current price on the opposite side of zero from the entry.
     *
     * On a spread this is nearly always a dropped minus sign, and it is expensive: a
     * position opened at -9.13 and marked at +9.13 books an 18.26 move that never
     * happened, which flows into open P&L, into TNE, and into the TNE/IM ratio that
     * decides whether the account reads "Healthy". Nothing else in the app would
     * question it, because the arithmetic is correct — only the input is wrong.
     *
     * Flagged, never corrected. A price is the trader's to state, and silently flipping a
     * sign on somebody's mark would be a worse bug than the one it fixes.
     */
    const markGiven = markSource === "typed";
    const signFlip = markGiven && mark !== 0 && p.avg !== 0 && Math.sign(mark) !== Math.sign(p.avg);
    return { ...p, key, brokerName: br.name, spec, dir, mark, markGiven, markSource, imLearned: learned !== null, signFlip, stop, hasStop, size, lev, im, upnl, risk, notional: Math.abs(mark) * size * p.lots, noMargin: learned === null && br.method === "fixed" && !n(spec.margin), method: br.method };
  });

  const accounts = B.map((b) => {
    const rs = rows.filter((r) => r.broker === b.id);
    const real = book.realized.filter((r) => r.broker === b.id);
    const IM = sum(rs, (r) => r.im), upnl = sum(rs, (r) => r.upnl);
    const realizedAll = sum(real, (r) => r.pnl), realizedToday = sum(real.filter((r) => isToday(r.ts)), (r) => r.pnl);
    let fund = funding(settings, b.id, now);
    let TNE = fund.base + upnl + (L.includeRealized || fund.fromLedger ? realizedAll : 0) - fund.charges;
    let accIM = IM, fromStatement = null;
    /*
     * An account the broker's statements cover runs on them. Equity is Orient's at the last close
     * plus what has changed since: the move from settlement on what was open, and the P/L (with
     * fees) on fills pasted since. With no new fills and prices at settlement that is exactly
     * Orient's figure — however Orient and RAMP each split realised from unrealised. Margin is
     * Orient's IM, plus the learned margin of whatever has been opened or closed since.
     * Money typed in as a fallback counts only until a statement shows it.
     */
    const feed = feeds[b.id];
    if (feed) {
      const sizeFn = (bk, prod) => sizeOf(byId[bk]?.products?.[prod], prod);
      const atClose = computeBook(withCommission(fills.filter((f) => f.broker === b.id && f.ts <= feed.cutoff), byId), sizeFn, (bk) => matchOf(byId[bk]));
      const pClose = pnlAt(atClose, (p) => settleOf(p.product, feed.settles) ?? p.avg, sizeFn);
      const pNow = realizedAll + upnl;
      const imOf = (p) => { const k = feed.imPer ? instrumentOf(p.product)?.kind : null; return k && feed.imPer[k] !== undefined ? feed.imPer[k] * p.lots : n(byId[b.id]?.products?.[p.product]?.margin) * p.lots; };
      const imChange = sum(rs, (r) => r.im) - sum(atClose.open, imOf);
      const onStatement = (c) => feed.cash.some((x) => Math.abs(x.amount - (c.type === "withdrawal" ? -n(c.amount) : n(c.amount))) < 0.01 && Math.abs(new Date(x.date) - new Date(c.ts)) <= 7 * 864e5);
      const transit = (settings.cash || []).filter((c) => c.broker === b.id && c.type !== "charge" && c.ts.slice(0, 10) > feed.date && !onStatement(c));
      const transitNet = sum(transit, (c) => (c.type === "withdrawal" ? -n(c.amount) : n(c.amount)));
      TNE = feed.anchor.equity + (pNow - pClose) + transitNet;
      accIM = Math.max(0, feed.anchor.im + imChange);
      fund = { ...fund, base: feed.anchor.equity, fromLedger: true };
      // Your fills' own P/L at the close, before commission — to tally against Orient's Profit/Loss.
      const gross = computeBook(fills.filter((f) => f.broker === b.id && f.ts <= feed.cutoff).map((f) => ({ ...f, fee: 0 })), sizeFn, (bk) => matchOf(byId[bk]));
      const fillsPl = fillsPlAt(gross, (p) => settleOf(p.product, feed.settles), sizeFn);
      fromStatement = { fillsPl, method: matchOf(byId[b.id]), date: feed.date, equity: feed.anchor.equity, im: feed.anchor.im, sinceClose: pNow - pClose, imChange, transit, cash: feed.cash, sums: feed.sums, closes: feed.closes, settleDays: feed.settleDays, lots: feed.lots, onStatement, imPer: feed.imPer, days: feed.days };
    }
    const callR = n(b.callRatio) / 100, stopR = n(b.stopRatio) / 100;
    return {
      ...b, capital: fund.base, fund, rows: rs, IM: accIM, upnl, realizedAll, realizedToday, TNE, callR, stopR, fromStatement,
      ratio: accIM > 0 ? TNE / accIM : Infinity,
      lossToCall: accIM > 0 ? TNE - accIM * callR : TNE,
      freeIM: (minR > 0 ? TNE / minR : TNE) - accIM,
      riskCap: fund.base * n(L.maxRiskPct) / 100,
      // This account's own share, in its own currency. Used when there is no honest
      // combined figure to fall back on.
      dailyCap: fund.base * n(L.dailyLossPct) / 100,
      notional: sum(rs, (r) => r.notional),
      totalRisk: sum(rs, (r) => r.risk || 0),
    };
  });
  const acct = (id) => accounts.find((a) => a.id === id);
  const capital = sum(B, (b) => funding(settings, b.id, now).base);
  const withPos = accounts.filter((a) => a.IM > 0);
  const weakest = withPos.length ? withPos.reduce((w, a) => (a.ratio < w.ratio ? a : w)) : null;
  const realizedToday = sum(accounts, (a) => a.realizedToday), upnl = sum(accounts, (a) => a.upnl);
  return {
    book, rows, accounts, acct, weakest, minR, capital,
    total: {
      TNE: sum(accounts, (a) => a.TNE), IM: sum(accounts, (a) => a.IM), upnl, realizedToday,
      realizedAll: sum(accounts, (a) => a.realizedAll), todayPnl: realizedToday + upnl,
      notional: sum(accounts, (a) => a.notional), totalRisk: sum(accounts, (a) => a.totalRisk),
      lossToCall: withPos.length ? Math.min(...withPos.map((a) => a.lossToCall)) : null,
    },
    /*
     * Null when the desk holds more than one currency: this is a percentage of combined
     * capital, and combined capital does not exist across currencies. Every reader below
     * falls back to the selected account's own cap, which does.
     */
    dailyCap: mixedCurrency(B) ? null : capital * n(L.dailyLossPct) / 100,
  };
}

// Builds scenario inputs for one broker account and runs it.
function scenarioFor(pf, settings, b) {
  const S = settings.scenario, M = settings.marks;
  const acc = pf.acct(b.id);
  const target = S.target === "call" ? acc.callR : S.target === "stop" ? acc.stopR : pf.minR;
  const prods = Object.entries(b.products || {}).map(([product, spec]) => {
    const key = `${b.id}|${product}`;
    const row = pf.rows.find((r) => r.key === key);
    const pos = row ? (row.side === "Long" ? row.lots : -row.lots) : 0;
    const mark = row ? row.mark : has(M[key]?.price) ? n(M[key].price) : null;
    const mv = S.moves[key] || { v: S.defV, unit: S.defUnit };
    // On a flat product you can say which way you're thinking of trading, so the
    // stressed price and the loss are worked out for that side rather than both.
    // A plan only counts while its instrument is one of the ones you've picked. Leaving lots
    // typed on something you later deselected must not quietly weigh on the account.
    // A real position always counts, picked or not — you can't untick your way out of risk.
    const picked = Array.isArray(S.pick) ? S.pick : null;
    const considered = picked ? picked.includes(key) : !!pos;
    // A plan now rides on top of an open position as well as standing alone on a flat one.
    const plan = considered && (M[key]?.dir === "long" || M[key]?.dir === "short") ? M[key].dir : null;
    // `avg` rides along so a plan can report the breakeven the trader would end up holding;
    // `planPrice` is the fill they named, blank meaning at the market.
    return { key, product, spec, pos, mark, avg: row ? row.avg : null, move: mv, plan,
      planLots: M[key]?.lots, planPrice: considered ? M[key]?.at : "", isOption: isOptionSymbol(product) };
  });
  // An option's premium does not move with the underlying one for one, so
  // stressing it the way a future is stressed gives an answer that is not
  // just imprecise but an order of magnitude out. Until it can be repriced
  // properly, options are left out of the stress and named instead.
  const optionsOn = prods.filter((p) => p.isOption && (p.pos || n(p.planLots) > 0));
  const stressed = prods.filter((p) => !p.isOption);
  const res = runScenario(b, acc, stressed, target);
  const st = statusOf(res.ratio, acc, pf.minR);
  return { acc, target, res, st, optionsOn,
    minMove: breakingMove(b, acc, stressed, pf.minR),
    callMove: breakingMove(b, acc, stressed, acc.callR),
    stopMove: breakingMove(b, acc, stressed, acc.stopR) };
}
const moveTxt = (x) => (x === null ? "No open positions"
  : Number.isNaN(x) ? "Enter a current price"
  : !isFinite(x) ? "Not reachable"
  : x === 0 ? "Already there"
  : `${x.toFixed(1)}% against you`);

const statusOf = (ratio, acc, minR) =>
  !isFinite(ratio) || !acc ? { cls: "dim", t: "Flat" } :
  ratio <= acc.stopR ? { cls: "bad", t: "Stop-out" } :
  ratio <= acc.callR ? { cls: "bad", t: "Margin call" } :
  ratio < minR ? { cls: "warn", t: "Below minimum" } : { cls: "ok", t: "Healthy" };

// ---------- icons ----------
const Icon = ({ d }) => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
);
const ICONS = {
  dash: <Icon d={<><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></>} />,
  risk: <Icon d={<><path d="M12 2l8 3v6c0 5-3.5 9-8 11-4.5-2-8-6-8-11V5z" /><path d="M12 8v5M12 16v.5" /></>} />,
  scen: <Icon d={<><path d="M3 3v18h18" /><path d="M7 15l4-4 3 3 6-7" /><path d="M20 7v4h-4" /></>} />,
  fills: <Icon d={<><path d="M8 6h13M8 12h13M8 18h13" /><circle cx="3.5" cy="6" r="1" /><circle cx="3.5" cy="12" r="1" /><circle cx="3.5" cy="18" r="1" /></>} />,
  closed: <Icon d={<><path d="M3 7h18v13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" /><path d="M2 3h20v4H2zM10 12h4" /></>} />,
  analysis: <Icon d={<><path d="M3 3v18h18" /><path d="M7 15l4-5 3 3 5-7" /><circle cx="11" cy="10" r="1.2" /><circle cx="14" cy="13" r="1.2" /></>} />,
  statements: <Icon d={<><path d="M6 2h9l5 5v15H6z" /><path d="M14 2v6h6M9 13h8M9 17h8" /></>} />,
  funds: <Icon d={<><rect x="2" y="6" width="20" height="13" rx="2" /><path d="M2 10h20M6 15h4" /><path d="M16 3l3 3-3 3" /></>} />,
  settings: <Icon d={<><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" /></>} />,
};

/*
 * A password field you can look at.
 *
 * Typing a long password blind, into a field that shows only dots, is how people
 * end up locked out of an account whose password they know perfectly well. The
 * eye is a button rather than a decorated span so it is reachable by keyboard,
 * and it says which state it will move you to rather than which state you are in.
 *
 * It starts hidden every time. Remembering "shown" across a page load would leave
 * somebody's password on screen in an office, which is the thing a password field
 * exists to prevent.
 */
function PasswordField({ value, onChange, autoComplete, autoFocus }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="pw-wrap">
      <input className="in" type={shown ? "text" : "password"} required
        autoComplete={autoComplete} autoFocus={autoFocus}
        value={value} onChange={onChange} />
      <button type="button" className="pw-eye" onClick={() => setShown((v) => !v)}
        aria-label={shown ? "Hide password" : "Show password"} title={shown ? "Hide password" : "Show password"}>
        {shown ? (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 3l18 18" />
            <path d="M10.6 5.2A9.7 9.7 0 0 1 12 5c5 0 9 4.5 10 7a15 15 0 0 1-3.2 4.1" />
            <path d="M6.2 6.7A15.2 15.2 0 0 0 2 12c1 2.5 5 7 10 7a9.9 9.9 0 0 0 4.3-1" />
            <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
          </svg>
        ) : (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        )}
      </button>
    </div>
  );
}

// Google's own mark, in Google's own colours. Drawn rather than fetched: the
// sign-in screen must not depend on a third party's server being up.
const GoogleMark = () => (
  <svg width="17" height="17" viewBox="0 0 18 18" aria-hidden="true">
    <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.91c1.7-1.57 2.69-3.88 2.69-6.62z" />
    <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.91-2.26c-.81.54-1.84.86-3.05.86-2.35 0-4.34-1.58-5.05-3.71H.96v2.33A9 9 0 0 0 9 18z" />
    <path fill="#FBBC05" d="M3.95 10.71a5.41 5.41 0 0 1 0-3.42V4.96H.96a9 9 0 0 0 0 8.08l2.99-2.33z" />
    <path fill="#EA4335" d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.59C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.96l2.99 2.33C4.66 5.16 6.65 3.58 9 3.58z" />
  </svg>
);

const F = ({ label, hint, children }) => <label className="f">{label}{children}{hint && <small>{hint}</small>}</label>;
const Side = ({ s }) => <span className={`side ${s === "Long" || s === "Buy" ? "long" : "short"}`}>{s}</span>;

// =====================================================================
/*
 * Referral capture: the link, then the claim.
 *
 * Two moments, minutes or weeks apart, and the gap between them is the whole problem. The
 * link is opened by somebody with no account — there is nobody to attribute anything to
 * yet. The account appears later, on a different page, often after a round trip through a
 * confirmation email that drops every query string on the way.
 *
 * So the code is parked in localStorage when the link is opened and claimed once an
 * account exists. Not a cookie: this is one device remembering one click for its own use,
 * it is never sent to anybody but our own endpoint, and it does not need to survive being
 * read by a third party's script.
 */
const REF_STORE = "nexus:ref";

/** The parked code, if there is one and it has not gone stale. */
function storedRef() {
  try {
    const parked = JSON.parse(localStorage.getItem(REF_STORE) || "null");
    if (!parked || !looksLikeRef(parked.code)) return null;
    /*
     * Checked here as well as on the server. The server is the one that decides — this
     * only stops us posting a claim we already know is a month past the window.
     */
    if (!refStillValid(parked.at)) { localStorage.removeItem(REF_STORE); return null; }
    return parked;
  } catch { return null; }
}

function useReferralCapture(user) {
  // Half one: somebody arrived on a link.
  useEffect(() => {
    const code = normaliseRef(new URLSearchParams(window.location.search).get("ref"));
    if (!looksLikeRef(code)) return;

    /*
     * First touch wins here too, before the server ever sees it. Someone who clicked
     * Cameron's link in March and Dale's in April belongs to Cameron, and overwriting the
     * parked code would quietly hand the credit to whoever sent the most recent email.
     */
    if (!storedRef()) {
      try { localStorage.setItem(REF_STORE, JSON.stringify({ code, at: new Date().toISOString() })); } catch { /* private mode; the visit still counts */ }
    }

    // Recorded as a visit. Fire and forget: a referral nobody can count is a small loss,
    // a sign-in page that will not load because an analytics call failed is a large one.
    fetch("/api/ref", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    }).catch(() => {});

    /*
     * Out of the address bar once it is stored.
     *
     * A ?ref= that lingers gets bookmarked, pasted into chat and shared around, and every
     * person who follows that copy is credited to an affiliate who never spoke to them.
     */
    const url = new URL(window.location.href);
    url.searchParams.delete("ref");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, []);

  // Half two: there is now an account to attach it to.
  useEffect(() => {
    if (!user || !isRemote) return;
    const parked = storedRef();
    if (!parked) return;

    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/ref", {
          method: "POST",
          headers: await authHeader(),
          body: JSON.stringify({ code: parked.code, capturedAt: parked.at }),
        });
        const body = await r.json().catch(() => ({}));
        /*
         * Cleared when the question is settled either way — claimed, or already belonging
         * to somebody else. Left in place only if the request itself failed, so a flaky
         * connection on signup day does not cost the affiliate the sale.
         */
        if (!cancelled && r.ok && (body.claimed || body.reason === "already_attributed" || body.known === false)) {
          localStorage.removeItem(REF_STORE);
        }
      } catch { /* try again next sign-in */ }
    })();
    return () => { cancelled = true; };
  }, [user?.id]);
}

export default function App() {
  const [user, setUser] = useState(undefined);
  // Set when you arrive from a password-reset email: the link has already signed
  // you in, so show "choose a new password" rather than the desk.
  const [recovering, setRecovering] = useState(false);
  /*
   * The address bar is the router.
   *
   * A router library would be four hundred kilobytes to tell two paths apart. This reads
   * which path was asked for, and the back button keeps working.
   *
   * It only works because vercel.json rewrites every path that is not an endpoint to
   * index.html — without that, /admin is a file Vercel does not have and it answers 404.
   * The negative lookahead on api/ in that rewrite is what keeps the serverless functions
   * reachable; swallow those and every endpoint returns this HTML page instead.
   *
   * That file cannot carry a comment of its own: JSON has none, and Vercel rejects a
   * rewrite object with an unknown key — which is exactly how /admin 404'd the first time
   * it shipped. scripts/vercel-check.mjs now fails the build for it instead.
   */
  const [path, setPath] = useState(() => window.location.pathname.replace(/\/+$/, "") || "/");
  useEffect(() => {
    const on = () => setPath(window.location.pathname.replace(/\/+$/, "") || "/");
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);

  useEffect(() => {
    /*
     * A session arriving from the portal is claimed before we ask who is signed in —
     * otherwise the first answer is "nobody" and the sign-in page flashes up over a
     * session that was already valid.
     */
    let cancelled = false;
    auth.adoptSessionFromUrl().then((adopted) => {
      if (adopted && !cancelled) {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
      if (!cancelled) db.getUser().then(setUser);
    });

    const stop = auth.onAuthChange((u, event) => {
      setUser(u);
      if (event === "PASSWORD_RECOVERY") setRecovering(true);
    });

    return () => { cancelled = true; stop(); };
  }, []);

  // Before any early return: hooks have to run in the same order every render.
  useReferralCapture(user);

  /*
   * Copy the sign-up details into the CRM table, once, after signing in.
   *
   * It cannot happen at sign-up: there is no session then, and `customers` is writable by
   * nobody but the server. So the details wait in user metadata until there is a token to
   * prove who they belong to, which is the first authenticated load — usually straight
   * after the confirmation link.
   *
   * Failure is swallowed on purpose. A name that did not sync is a row to tidy up later;
   * it is never a reason to stand between somebody and their own book.
   */
  useEffect(() => {
    if (!user || !isRemote) return;
    auth.syncProfile().catch(() => {});
  }, [user?.id]);

  if (user === undefined) return <div className="auth dim">Loading Nexus…</div>;
  if (recovering) return <SignInPage><NewPassword onDone={() => setRecovering(false)} /></SignInPage>;
  if (!user) return <SignInPage><SignIn /></SignInPage>;
  /*
   * /admin is checked before the subscription gate, not after.
   *
   * An operator's own subscription is beside the point — somebody has to be able to fix a
   * billing problem while their own trial is expired, and locking the admin screens behind
   * the paywall is how a business locks itself out of its own controls.
   */
  if (path.startsWith("/admin")) return <ConfirmHost><AdminPage key={user.id} user={user} path={path} /></ConfirmHost>;
  return <ConfirmHost><Gate key={user.id} user={user} /></ConfirmHost>;
}

/*
 * The operator's screen, at /admin.
 *
 * Subscriptions only — who signed up, what they hold, and the controls to change it by
 * hand. It shows no fills, no positions and no figure from anybody's book. Running the
 * business does not need that, and helping yourself to a customer's trading because you
 * happen to own the database is the kind of thing that has to be disclosed before it is
 * built, not discovered afterwards.
 */
/*
 * The tabs. Reports and Sections from the research admin have no meaning here — Nexus
 * publishes nothing — and everything else does.
 */
const ADMIN_TABS = [
  { path: "/admin", label: "Overview" },
  { path: "/admin/customers", label: "Customers" },
  { path: "/admin/usage", label: "Usage" },
  { path: "/admin/logins", label: "Logins" },
  { path: "/admin/codes", label: "Codes" },
  { path: "/admin/payments", label: "Payments" },
  { path: "/admin/affiliates", label: "Affiliates" },
];

function AdminPage({ user, path }) {
  const [allowed, setAllowed] = useState(undefined);
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    setErr(null);
    try {
      const r = await fetch("/api/admin/customers", { headers: await authHeader() });
      if (r.status === 403) { setAllowed(false); return; }
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not load the accounts.");
      setAllowed(true);
      setRows(body.customers);
    } catch (e) { setErr(e.message); setAllowed(true); }
  }, []);

  useEffect(() => { db.isAdmin().then((ok) => { if (!ok) setAllowed(false); else load(); }); }, [load]);

  const setSub = async (row, status, endsAt) => {
    setBusy(row.id); setErr(null);
    try {
      const r = await fetch("/api/admin/subscription", {
        method: "POST",
        headers: await authHeader(),
        body: JSON.stringify({ userId: row.id, status, currentPeriodEnd: endsAt || null }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not save that.");
      await load();
    } catch (e) { setErr(e.message); } finally { setBusy(null); }
  };

  if (allowed === undefined) return <div className="auth dim">Checking…</div>;

  /*
   * A plain "not found", not "you are not an admin".
   *
   * Telling somebody the page exists and they are not important enough is an invitation to
   * keep trying. It also says nothing about who is.
   */
  if (allowed === false) return (
    <SignInPage>
      <div className="signin-card">
        <h2>Nothing here</h2>
        <p className="lede">That page does not exist for this account.</p>
        <a className="btn full" href="/">Back to the desk</a>
      </div>
    </SignInPage>
  );

  const tab = ADMIN_TABS.find((t) => t.path === path) ?? ADMIN_TABS[0];
  const go = (to) => (e) => {
    e.preventDefault();
    // pushState rather than a reload: the admin data is already in hand, and refetching it
    // to change tab is a spinner nobody asked for. popstate in App puts the back button back.
    window.history.pushState(null, "", to);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };

  return (
    <div className="admin">
      <header className="admin-top">
        <div className="admin-brand">
          {/* The same mark as the sign-in page. An operator moving between the two should
              not have to check which product they are looking at. */}
          <div className="admin-mark" aria-hidden="true">N</div>
          <div className="admin-titles">
            <h1>Nexus admin</h1>
            <p className="dim">Subscriptions, payments, codes and usage. No customer's trading is shown here.</p>
          </div>
        </div>
        <div className="admin-who">
          <span className="dim">{user.email}</span>
          <a className="btn ghost" href="/">Back to the desk</a>
        </div>
      </header>

      <nav className="admin-tabs" aria-label="Admin sections">
        {ADMIN_TABS.map((t) => (
          <a key={t.path} href={t.path} onClick={go(t.path)}
            aria-current={t.path === tab.path ? "page" : undefined}>{t.label}</a>
        ))}
      </nav>

      {err && <div className="signin-err" style={{ margin: "0 0 12px" }}>{err}</div>}

      {/*
        * A failed load is not a slow one.
        *
        * The tab bodies below read `rows === null` as "still loading" and say so. That is
        * right until a load FAILS, at which point rows stays null for good and the screen
        * shows a red error above the word "Loading…" — telling somebody it is broken and
        * still working in the same breath. The tabs stand down while there is nothing to
        * show and something to say instead.
        */}
      {err && !rows ? (
        <section className="panel">
          <div className="pb">
            <p className="dim" style={{ marginTop: 0 }}>
              Nothing could be loaded, so there is nothing to show here. The tabs will fill in
              once the problem above is fixed.
            </p>
            {/* "Server is not configured" has exactly one cause and it is worth naming, because
                the fix is in a dashboard rather than anywhere a person would think to look. */}
            {err.includes("not configured") && (
              <p className="dim" style={{ fontSize: 12 }}>
                This one means the server is missing <b>SUPABASE_URL</b> and{" "}
                <b>SUPABASE_SERVICE_ROLE_KEY</b>. They are set in the hosting dashboard, not in
                this application, and a deploy has to follow before they take effect. Neither
                may carry a <b>VITE_</b> prefix — that would publish the service key to every
                browser.
              </p>
            )}
            <button className="btn" onClick={load}>Try again</button>
          </div>
        </section>
      ) : (
        <>
      {tab.path === "/admin" && <AdminOverview rows={rows} onRefresh={load} />}
      {tab.path === "/admin/customers" && <AdminCustomers rows={rows} busy={busy} onSet={setSub} onSaved={load} onRefresh={load} />}
      {tab.path === "/admin/logins" && <AdminLogins rows={rows} onRefresh={load} />}
      {tab.path === "/admin/usage" && <AdminUsage rows={rows} />}
      {tab.path === "/admin/codes" && <AdminCodes />}
      {tab.path === "/admin/payments" && <AdminPayments />}
      {tab.path === "/admin/affiliates" && <AdminAffiliates />}
        </>
      )}
    </div>
  );
}

/*
 * The numbers somebody opens this page to see.
 *
 * All of them come from the one fetch the page already made — a separate endpoint per tile
 * would be four round trips to count rows that are already in the browser.
 */
function AdminOverview({ rows, onRefresh }) {
  if (!rows) return <div className="panel"><div className="pb dim">Loading…</div></div>;

  const live = rows.filter((r) => hasAccess(r.sub));
  const trialing = rows.filter((r) => accessState(r.sub) === "trialing");
  const paying = rows.filter((r) => accessState(r.sub) === "active");
  const cold = trialing.filter((r) => r.fills === 0);
  const lapsed = rows.filter((r) => ["trial_over", "lapsed", "canceled"].includes(accessState(r.sub)));
  const nothing = rows.filter((r) => accessState(r.sub) === "none");
  // Soonest to run out, ignoring the open-ended: a comp with no end date is not "next".
  const ending = live
    .filter((r) => r.sub?.current_period_end)
    .sort((a, b) => new Date(a.sub.current_period_end) - new Date(b.sub.current_period_end))
    .slice(0, 5);
  const day = (v) => new Date(v).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" });

  return (
    <>
      <section className="panel">
        <div className="ph">
          <h2>Where things stand</h2>
          <button className="btn ghost" onClick={onRefresh}>Refresh</button>
        </div>
        {/*
          * The desk's dense KPI strip is right where screen space is contested. Here there
          * is space, and these figures are the reason somebody opened the page — so they
          * get room, a consistent label, and a line of context underneath where the bare
          * number would otherwise need explaining.
          */}
        <div className="admin-metrics">
          <div className="metric"><label>Accounts</label><b>{rows.length}</b>
            <span className="sub">Every sign-up, ever</span></div>
          <div className="metric"><label>With access</label><b className={live.length ? "ok" : "faint"}>{live.length}</b>
            <span className="sub">Trialing, paying or comped</span></div>
          <div className="metric"><label>Paying</label><b className={paying.length ? "ok" : "faint"}>{paying.length}</b>
            <span className="sub">On a live subscription</span></div>
          <div className="metric"><label>On trial</label><b>{trialing.length}</b>
            <span className="sub">{cold.length > 0 ? `${cold.length} imported nothing yet` : "All have imported fills"}</span></div>
          <div className="metric"><label>Lapsed</label><b className={lapsed.length ? "bad" : "faint"}>{lapsed.length}</b>
            <span className="sub">Had access, no longer do</span></div>
          <div className="metric"><label>Never held</label><b className="faint">{nothing.length}</b>
            <span className="sub">Signed up, took nothing</span></div>
        </div>
      </section>

      {cold.length > 0 && (
        <section className="panel">
          <div className="ph"><h2>Trials that have not started<span className="dim">{cold.length}</span></h2>
            <span className="faint" style={{ fontSize: 11 }}>Live trial, no fills imported — the ones to ring</span></div>
          <div className="tw"><table>
            <thead><tr><th className="txt">Customer</th><th>Days left</th><th>Signed up</th></tr></thead>
            <tbody>{cold.map((r) => (
              <tr key={r.id}>
                <td className="txt">{r.crm?.full_name || r.email}</td>
                <td className="num">{daysLeft(r.sub) ?? "—"}</td>
                <td className="num">{day(r.createdAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </section>
      )}

      <section className="panel">
        <div className="ph"><h2>Running out next</h2><span className="sub">Soonest first</span></div>
        {/* Outside the table for the same reason as the invoices one: .tw scrolls, and a
            centred cell inside it centres on the table rather than the screen. */}
        {ending.length === 0 ? (
          <div className="admin-empty">
            <b>Nothing is running out</b>
            No account has an end date — open-ended access does not appear here.
          </div>
        ) : (
        <div className="tw"><table>
          <thead><tr><th className="txt">Customer</th><th className="txt">Holds</th><th>Runs until</th><th>Days left</th></tr></thead>
          <tbody>
            {ending.map((r) => (
              <tr key={r.id}>
                <td className="txt">{r.crm?.full_name || r.email}</td>
                {/* Trialing and active both mean "has access", but only one of them is
                    revenue. Colouring them the same makes a page of trials read like a
                    page of customers. */}
                <td className="txt"><span className={`pill ${accessState(r.sub) === "active" ? "ok" : "dim"}`}>{accessState(r.sub)}</span></td>
                <td className="num">{day(r.sub.current_period_end)}</td>
                <td className="num">{daysLeft(r.sub) ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
        )}
      </section>
    </>
  );
}

/*
 * How hard each account is using the product. Counts and dates only.
 *
 * The question this answers is "is this one real" — somebody with four thousand fills
 * across three brokers is running their book here and will notice if it breaks; somebody
 * with eleven from a fortnight ago is not, whatever their subscription says.
 */
function AdminUsage({ rows }) {
  if (!rows) return <div className="panel"><div className="pb dim">Loading…</div></div>;
  const day = (v) => (v ? new Date(v).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "—");
  const ranked = [...rows].sort((a, b) => b.fills - a.fills);

  return (
    <section className="panel">
      <div className="ph">
        <h2>Usage<span className="dim">counts and dates only</span></h2>
        <span className="faint" style={{ fontSize: 11 }}>No fill, price, size or position is shown</span>
      </div>
      <div className="tw"><table>
        <thead><tr>
          <th className="txt">Customer</th><th>Fills</th><th>Brokers</th><th>Products</th>
          <th>First trade</th><th>Last trade</th><th>Last import</th><th>Last seen</th>
        </tr></thead>
        <tbody>
          {ranked.map((r) => {
            const u = r.usage;
            return (
              <tr key={r.id}>
                <td className="txt">{r.crm?.full_name || r.email}</td>
                <td className="num">{r.fills ? r.fills.toLocaleString() : <span className="faint">none</span>}</td>
                <td className="num">{u ? Number(u.brokers) : "—"}</td>
                <td className="num">{u ? Number(u.products) : "—"}</td>
                <td className="num">{day(u?.first_fill)}</td>
                <td className="num">{day(u?.last_fill)}</td>
                <td className="num">{day(u?.last_import)}</td>
                <td className="num">{day(r.lastSignInAt)}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div>
    </section>
  );
}

function AdminCustomers({ rows, busy, onSet, onSaved, onRefresh }) {
  return (
    <section className="panel">
      <div className="ph">
        <h2>Customers<span className="dim">{rows ? rows.length : ""}</span></h2>
        <button className="btn ghost" onClick={onRefresh}>Refresh</button>
      </div>
      <div className="tw">
        <table>
          <thead><tr>
            <th className="txt">Customer</th><th className="txt">Stage</th><th className="txt">Access</th>
            <th>Runs until</th><th>Fills</th><th>Signed up</th><th>Last seen</th><th className="txt">Change</th>
          </tr></thead>
          <tbody>
            {!rows && <tr><td colSpan={8} className="dim">Loading…</td></tr>}
            {rows && rows.length === 0 && <tr><td colSpan={8} className="dim">No accounts yet.</td></tr>}
            {rows?.map((row) => <AdminRow key={row.id} row={row} busy={busy === row.id} onSet={onSet} onSaved={onSaved} />)}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/*
 * Issue and track access codes.
 *
 * A code is a promise of access rather than access itself: the days it grants start when it
 * is redeemed, not when it is issued. So it carries two lifetimes — how long it stays
 * redeemable, and how much it buys — and conflating them is how somebody ends up with a
 * code that expired before they opened the email.
 */
/*
 * Issuing and repairing client logins.
 *
 * Its own tab rather than more columns on Customers: issuing a credential is a different
 * job from changing somebody's subscription, done at a different moment, and a screen where
 * both live is one where the wrong button is one row away from the right one.
 *
 * Everything here is an action a person takes on behalf of somebody who cannot do it
 * themselves. The server checks the admins table on every one of them; this screen is a
 * convenience, never the lock.
 */
/*
 * Fix a name where the names are read.
 *
 * Only the two fields that are shown on this tab. The stage, the phone number and the
 * desk's notes belong to the Customers tab and are not sent at all — the server leaves a
 * column it was not given alone, so renaming somebody here cannot quietly erase what
 * somebody else wrote about them there.
 */
function EditClientName({ row, onClose, onSaved }) {
  const crm = row.crm ?? {};
  const [fullName, setFullName] = useState(crm.full_name ?? "");
  const [firm, setFirm] = useState(crm.firm ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/admin/customer", {
        method: "POST", headers: await authHeader(),
        body: JSON.stringify({ userId: row.id, fullName, firm }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not save that.");
      await onSaved?.();
      onClose();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <tr className="admin-notes">
      <td colSpan={5}>
        <div className="admin-notes-in">
          <div className="fg c2">
            <F label="Name" hint="Shown here, on the Customers tab and on their statements.">
              <input className="in" value={fullName} autoFocus disabled={busy}
                onChange={(e) => setFullName(e.target.value)} placeholder="Who you deal with" />
            </F>
            <F label="Firm" hint="Optional.">
              <input className="in" value={firm} disabled={busy}
                onChange={(e) => setFirm(e.target.value)} />
            </F>
          </div>
          {err && <div className="signin-err">{err}</div>}
          <div className="admin-set">
            <button className="btn" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save"}</button>
            <button className="btn ghost" disabled={busy} onClick={onClose}>Cancel</button>
            <span className="faint" style={{ fontSize: 11.5 }}>
              Their login ID and password are not touched by this.
            </span>
          </div>
        </div>
      </td>
    </tr>
  );
}

function AdminLogins({ rows, onRefresh }) {
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  /*
   * The one-time password, held in this component and nowhere else.
   *
   * Not in the row, not in a toast that reappears, not written back to the server. It is on
   * screen until the admin dismisses it or leaves, and then it is gone — if they lose it
   * before passing it on, the answer is to issue another, not to look it up.
   */
  const [issued, setIssued] = useState(null);

  /*
   * The new-client form, held here rather than in a child component.
   *
   * The thing it produces — an id and a one-time password — is displayed by the panel above,
   * which the Issue button also fills. One place that shows a credential, not two.
   */
  const blank = { fullName: "", email: "", firm: "", whatsapp: "", grantAccess: true };
  const [draft, setDraft] = useState(blank);
  const [making, setMaking] = useState(false);
  /*
   * Which row is being renamed, if any. One at a time: two open editors on one table is two
   * sets of unsaved changes and no way to tell which is which.
   */
  const [editing, setEditing] = useState(null);
  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e.target.value }));

  const create = async (e) => {
    e.preventDefault();
    setMaking(true); setErr(null);
    try {
      const r = await fetch("/api/admin/create-client", {
        method: "POST",
        headers: await authHeader(),
        body: JSON.stringify(draft),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "That did not work.");
      setIssued({
        email: body.email,
        fullName: body.fullName,
        loginId: body.loginId,
        tempPassword: body.tempPassword,
        granted: body.granted,
        notes: body.notes ?? [],
      });
      setDraft(blank);
      await onRefresh?.();
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e2) { setErr(e2.message); } finally { setMaking(false); }
  };

  const act = async (row, action, confirmText) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(`${row.id}|${action}`); setErr(null);
    try {
      const r = await fetch("/api/admin/client-login", {
        method: "POST",
        headers: await authHeader(),
        body: JSON.stringify({ action, userId: row.id }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "That did not work.");
      if (body.tempPassword) setIssued({ email: row.email, loginId: body.loginId, tempPassword: body.tempPassword });
      await onRefresh?.();
    } catch (e) { setErr(e.message); } finally { setBusy(null); }
  };

  const lockedUntil = (login) => {
    if (!login) return null;
    const s = lockState({ failures: login.failures, lastFailureAt: login.last_failure_at });
    return s.locked ? s.until : null;
  };
  const day = (v) => (v ? new Date(v).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "—");

  if (rows === null) return <div className="empty">Loading…</div>;

  return (
    <>
      {issued && (
        <section className="panel">
          <div className="ph">
            <h2>Hand these over<span className="dim">shown once</span></h2>
            <div className="actions"><button className="btn ghost" onClick={() => setIssued(null)}>Done</button></div>
          </div>
          <div className="pb">
            <p style={{ marginTop: 0 }}>
              Login ID <b className="num" style={{ fontSize: 20 }}>{issued.loginId}</b>
              {" · "}temporary password <b className="num" style={{ fontSize: 20 }}>{issued.tempPassword}</b>
            </p>
            <p className="faint" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.6 }}>
              For {issued.fullName || issued.email || "them"}{issued.fullName && issued.email ? ` (${issued.email})` : ""}.
              {!issued.email && " No email address is held for them, so a forgotten password is yours to reset."}{" "}
              <b>This password is not stored anywhere</b> — it exists on this screen and
              nowhere else, so copy it before you close this. They will be made to choose their own the
              first time they sign in, and set up an authenticator straight after. If it is lost before
              then, issue another.
              {issued.granted === false && " They have no access yet — set a subscription on the Customers tab."}
            </p>
            {/* Things that did not save. The login works regardless, which is why these are a
                note here rather than a failure that threw the whole creation away. */}
            {issued.notes?.length > 0 && (
              <ul className="warn" style={{ margin: "10px 0 0", paddingLeft: 18, fontSize: 11.5, lineHeight: 1.6 }}>
                {issued.notes.map((n) => <li key={n}>{n}</li>)}
              </ul>
            )}
          </div>
        </section>
      )}

      {/*
        * Making a client, rather than waiting for one to make themselves.
        *
        * The table below can only issue an id to an account that already exists, which until
        * now meant the client had to find a public sign-up form, invent a password and
        * register an address before the desk could give them the number they actually sign in
        * with. This panel does the whole thing in one press, and the public form is gone.
        */}
      <section className="panel">
        <div className="ph">
          <h2>Add a client<span className="dim">creates the account and the login together</span></h2>
        </div>
        <div className="pb">
          <form className="admin-issue" style={{ maxWidth: 760 }} onSubmit={create}>
            <div className="fg c2">
              <label className="f">Full name <small>As it should appear on their statements.</small>
                <input className="in" value={draft.fullName} onChange={set("fullName")}
                  placeholder="Their name" required disabled={making} />
              </label>
              <label className="f">Email <small>Optional. For resets and receipts — they sign in with the number, not this. Several clients may share one address.</small>
                <input className="in" type="email" value={draft.email} onChange={set("email")}
                  placeholder="Leave blank if they have none" disabled={making} />
              </label>
            </div>
            <div className="fg c2">
              <label className="f">Firm <small>Optional.</small>
                <input className="in" value={draft.firm} onChange={set("firm")} disabled={making} />
              </label>
              <label className="f">WhatsApp <small>Optional.</small>
                <input className="in" value={draft.whatsapp} onChange={set("whatsapp")} disabled={making} />
              </label>
            </div>
            <div className="sep" />
            <label className="check">
              <input type="checkbox" checked={draft.grantAccess} disabled={making}
                onChange={(e) => setDraft((d) => ({ ...d, grantAccess: e.target.checked }))} />
              <span>Give them access straight away{" "}
                <span className="faint">— open-ended, no end date. Leave this unticked and they can sign in
                but the desk stays gated until you set a subscription on the Customers tab.</span>
              </span>
            </label>
            <div>
              <button className="btn" type="submit" disabled={making}>
                {making ? "Creating…" : "Create the account and issue a login"}
              </button>
            </div>
          </form>
        </div>
      </section>

      <section className="panel">
        <div className="ph">
          <h2>Client logins<span className="dim">{rows.filter((r) => r.login).length} of {rows.length} issued</span></h2>
        </div>
        {err && <div className="pb" style={{ paddingBottom: 0 }}><div className="signin-err">{err}</div></div>}
        <div className="tw">
          <table>
            <thead><tr>
              <th className="txt">Account</th><th className="txt">Login ID</th><th className="txt">State</th>
              <th className="txt">Last used</th><th className="txt"></th>
            </tr></thead>
            <tbody>
              {rows.map((row) => {
                const login = row.login;
                const locked = lockedUntil(login);
                const working = busy?.startsWith(`${row.id}|`);
                return (
                  <Fragment key={row.id}>
                  <tr>
                    {/* Never row.email on its own: an account created without an address of
                        its own carries a synthetic one that reaches nobody, and printing it
                        here invites somebody to write to it. */}
                    <td className="txt">{(() => {
                      const to = contactEmailOf({ authEmail: row.email, recoveryEmail: login?.recovery_email });
                      const name = row.crm?.full_name;
                      return (<>
                        {name || to || <span className="faint">No name or address</span>}
                        {name && to && <div className="faint">{to}</div>}
                        {!to && name && <div className="faint">No email address</div>}
                      </>);
                    })()}</td>
                    <td className="txt">
                      {login ? <b className="num">{login.login_id}</b> : <span className="faint">none yet</span>}
                    </td>
                    <td className="txt">
                      {!login ? <span className="faint">—</span>
                        : locked ? <span className="pill bad" title={`Until ${new Date(locked).toLocaleTimeString()}`}>locked</span>
                        : login.status !== "active" ? <span className="pill bad">suspended</span>
                        : login.must_change_password ? <span className="pill warn">must change password</span>
                        : <span className="pill ok">active</span>}
                    </td>
                    <td className="txt dim">{login ? day(login.last_sign_in_at) : "—"}</td>
                    <td className="txt">
                      <div className="admin-set">
                        {/*
                          * Renaming where the names are shown.
                          *
                          * The same editor lives on the Customers tab, behind a name that
                          * looks like text and happens to be a button. Nobody finds it. The
                          * desk reads names here, so it should be able to fix them here.
                          */}
                        <button className="btn ghost" disabled={working}
                          onClick={() => setEditing(editing === row.id ? null : row.id)}>
                          {editing === row.id ? "Close" : "Edit"}
                        </button>
                        {!login ? (
                          <button className="btn" disabled={working}
                            onClick={() => act(row, "issue", `Issue a login ID for ${row.email}?\n\nThis sets a temporary password, so their current one stops working.`)}>
                            {working ? "…" : "Issue a login"}
                          </button>
                        ) : (
                          <>
                            <button className="btn ghost" disabled={working}
                              onClick={() => act(row, "reset-password", `Reset the password for ${row.email}?\n\nTheir current password stops working immediately.`)}>
                              Reset password
                            </button>
                            {locked && <button className="btn ghost" disabled={working}
                              onClick={() => act(row, "clear-lockout")}>Clear lockout</button>}
                            <button className="btn ghost" disabled={working}
                              onClick={() => act(row, "clear-2fa", `Remove the authenticator for ${row.email}?\n\nOnly do this if you are certain who you are speaking to. It also deletes their recovery codes, and they will set up a new authenticator next time they sign in.\n\nIf they still have a recovery code, they do not need this — they can do it themselves.`)}>
                              Clear 2FA
                            </button>
                            {login.status === "active"
                              ? <button className="btn ghost" disabled={working}
                                  onClick={() => act(row, "suspend", `Suspend the login for ${row.email}?\n\nTheir data is untouched and they can still sign in with their email address.`)}>Suspend</button>
                              : <button className="btn ghost" disabled={working}
                                  onClick={() => act(row, "resume")}>Resume</button>}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                  {editing === row.id && (
                    <EditClientName row={row} onClose={() => setEditing(null)} onSaved={onRefresh} />
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="pb" style={{ paddingTop: 9 }}>
          <p className="faint" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.6 }}>
            Issuing a login <b>sets a temporary password</b>, so whatever the client is using now stops
            working — tell them before you press it, not after.
            {" "}Suspending stops the login and nothing else: their data is untouched and, while the email
            door is still open, they can still sign in that way.
            {" "}A lockout clears itself after fifteen minutes; the button is for a client on the phone who
            cannot wait.
            {" "}<b>Clear 2FA is the one to be careful with.</b> A client who still has a recovery code does
            not need you — they can remove the authenticator themselves. Somebody asking you to do it has
            lost both, or is not who they say they are.
          </p>
        </div>
      </section>
    </>
  );
}

function AdminCodes() {
  const [codes, setCodes] = useState(null);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(null);
  const [d, setD] = useState({ count: 1, grantsDays: 365, validityDays: 30, email: "", note: "" });
  const set = (k) => (e) => setD((x) => ({ ...x, [k]: e.target.value }));

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/admin/codes", { headers: await authHeader() });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not read the codes.");
      setCodes(body.codes);
    } catch (e) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const issue = async () => {
    setBusy(true); setErr(null); setMade(null);
    try {
      const r = await fetch("/api/admin/codes", {
        method: "POST", headers: await authHeader(),
        body: JSON.stringify({
          count: Number(d.count), grantsDays: Number(d.grantsDays),
          // Blank means never expires, and that is a choice rather than an omission —
          // sent as an explicit null so the server does not fill in a default.
          validityDays: String(d.validityDays).trim() === "" ? null : Number(d.validityDays),
          email: d.email, note: d.note,
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not issue those codes.");
      setMade(body.codes);
      await load();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  const day = (v) => (v ? new Date(v).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "—");
  const live = (codes ?? []).filter((c) => !c.redeemed_at).length;

  return (
    <section className="panel">
      <div className="ph">
        <h2>Access codes<span className="dim">{codes ? `${live} unused of ${codes.length}` : ""}</span></h2>
        <button className="btn ghost" onClick={() => setOpen((v) => !v)}>{open ? "Close" : "Issue codes"}</button>
      </div>

      {open && (
        <div className="pb admin-issue">
          <div className="fg c2">
            <F label="How many" hint="Up to 50 at a time"><input className="in" type="number" min="1" max="50" value={d.count} onChange={set("count")} /></F>
            <F label="Days of access each grants" hint="Starts when redeemed, not now"><input className="in" type="number" min="1" value={d.grantsDays} onChange={set("grantsDays")} /></F>
            <F label="Code expires in (days)" hint="Blank never expires"><input className="in" type="number" min="1" value={d.validityDays} onChange={set("validityDays")} /></F>
            <F label="Issued to (optional)"><input className="in" type="email" value={d.email} onChange={set("email")} placeholder="them@firm.com" /></F>
          </div>
          <F label="Note (optional)" hint="Who it went to and why. Internal."><input className="in" value={d.note} onChange={set("note")} /></F>
          {err && <div className="signin-err">{err}</div>}
          <div className="admin-set">
            <button className="btn" disabled={busy} onClick={issue}>{busy ? "Issuing…" : "Issue"}</button>
          </div>
          {made && (
            <div className="admin-made">
              <p className="dim">Issued. Copy them now — they are listed below too.</p>
              <textarea className="in" readOnly rows={Math.min(6, made.length)} value={made.join("\n")}
                onFocus={(e) => e.target.select()} />
            </div>
          )}
        </div>
      )}

      <div className="tw">
        <table>
          <thead><tr>
            <th className="txt">Code</th><th>Grants</th><th>Expires</th>
            <th className="txt">Issued to</th><th className="txt">Status</th><th>Issued</th>
          </tr></thead>
          <tbody>
            {!codes && <tr><td colSpan={6} className="dim">Loading…</td></tr>}
            {codes?.length === 0 && <tr><td colSpan={6} className="dim">No codes yet.</td></tr>}
            {codes?.map((c) => (
              <tr key={c.code}>
                <td className="txt num">{c.code}</td>
                <td className="num">{c.grants_days}d</td>
                {/* Blank is "never", said in words so nobody reads it as a missing value. */}
                <td className="num">{c.expires_at ? day(c.expires_at) : <span className="faint">never</span>}</td>
                <td className="txt">{c.issued_to_email || <span className="faint">{c.note || "—"}</span>}</td>
                <td className="txt">
                  {c.redeemed_at
                    ? <span className="pill ok">used · {c.redeemed_email || "—"}</span>
                    : <span className="pill dim">unused</span>}
                </td>
                <td className="num">{day(c.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/*
 * The affiliate programme.
 *
 * Three questions on one screen, because they are asked together: who is sending people,
 * whether those people convert, and what is owed as a result. The rewards table underneath
 * is the ledger — it is what somebody gets paid from, so it shows the rate that applied at
 * the time rather than the rate on the affiliate today.
 */
function AdminAffiliates() {
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(null);

  /*
   * reward_value starts EMPTY, and stays empty until somebody types a number.
   *
   * Not 20, not 10, not a placeholder that looks like a suggestion. The database refuses a
   * rate it was not given and so does the endpoint; prefilling the form would defeat both
   * of them from the one place a person is actually deciding. A rate nobody typed is a
   * commission nobody agreed to pay.
   */
  const BLANK = { name: "", email: "", reward_kind: "percent", reward_value: "", reward_scope: "first", code: "", note: "" };
  const [d, setD] = useState(BLANK);
  const set = (k) => (e) => setD((x) => ({ ...x, [k]: e.target.value }));

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/admin/affiliates", { headers: await authHeader() });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not read the affiliates.");
      setData(body);
    } catch (e) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const create = async () => {
    setBusy(true); setErr(null); setMade(null);
    try {
      const r = await fetch("/api/admin/affiliates", {
        method: "POST", headers: await authHeader(),
        body: JSON.stringify({
          name: d.name, email: d.email, reward_kind: d.reward_kind,
          // Sent as typed. Empty stays empty so the server can refuse it rather than
          // receiving a 0 this screen invented on the operator's behalf.
          reward_value: String(d.reward_value).trim(),
          reward_scope: d.reward_scope, code: d.code, note: d.note,
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not create that affiliate.");
      setMade(body.code);
      setD(BLANK);
      await load();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  const setStatus = async (patch) => {
    setErr(null);
    try {
      const r = await fetch("/api/admin/affiliates", {
        method: "PATCH", headers: await authHeader(), body: JSON.stringify(patch),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not update that.");
      await load();
    } catch (e) { setErr(e.message); }
  };

  const day = (v) => (v ? new Date(v).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "—");

  /*
   * Minor units to something readable, in the currency that was recorded with it.
   *
   * Never the desk's display currency: this is what was actually taken, and restating a
   * euro payment in dollars at today's rate would make the ledger disagree with the
   * invoice it came from.
   */
  const minor = (v, cur) => {
    const n = Number(v) || 0;
    if (!cur) return (n / 100).toFixed(2);
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur }).format(n / 100); }
    catch { return `${cur} ${(n / 100).toFixed(2)}`; }
  };

  const affiliates = data?.affiliates ?? null;
  const rewards = data?.rewards ?? [];
  const live = (affiliates ?? []).filter((a) => a.status === "active").length;

  return (
    <>
      <section className="panel">
        <div className="ph">
          <h2>Affiliates<span className="dim">{affiliates ? `${live} active of ${affiliates.length}` : ""}</span></h2>
          <button className="btn ghost" onClick={() => { setOpen((v) => !v); setErr(null); }}>{open ? "Close" : "New affiliate"}</button>
        </div>

        {open && (
          <div className="pb admin-issue">
            <div className="fg c2">
              <F label="Name"><input className="in" value={d.name} onChange={set("name")} placeholder="Who they are" /></F>
              <F label="Email (optional)" hint="Used to catch self-referrals"><input className="in" type="email" value={d.email} onChange={set("email")} placeholder="them@firm.com" /></F>
              <F label="Reward type">
                <select className="in" value={d.reward_kind} onChange={set("reward_kind")}>
                  <option value="percent">Percentage of the payment</option>
                  <option value="fixed">Fixed amount per conversion</option>
                  <option value="free_months">Free months on their own account</option>
                </select>
              </F>
              <F
                label={d.reward_kind === "percent" ? "Rate (%)" : d.reward_kind === "free_months" ? "Months" : "Amount (minor units)"}
                hint="Required. There is no default."
              >
                <input className="in" type="number" min="0" step="any" value={d.reward_value}
                  onChange={set("reward_value")} placeholder="" />
              </F>
              <F label="Earned on" hint={d.reward_kind === "free_months" ? "Free months are granted once per conversion" : "Every payment means for as long as they keep paying"}>
                <select className="in" value={d.reward_scope} onChange={set("reward_scope")}>
                  <option value="first">The first payment only</option>
                  <option value="recurring">Every payment</option>
                </select>
              </F>
              <F label="Code (optional)" hint="Blank generates one"><input className="in" value={d.code} onChange={set("code")} placeholder="REF-7K4P" /></F>
            </div>
            <F label="Note (optional)" hint="The deal as agreed. Internal."><input className="in" value={d.note} onChange={set("note")} /></F>
            {err && <div className="signin-err">{err}</div>}
            <div className="admin-set">
              <button className="btn" disabled={busy} onClick={create}>{busy ? "Creating…" : "Create affiliate"}</button>
            </div>
            {made && (
              <div className="admin-made">
                <p className="dim">Created. Their link:</p>
                <textarea className="in" readOnly rows={1} value={`${window.location.origin}/?ref=${made}`}
                  onFocus={(e) => e.target.select()} />
              </div>
            )}
          </div>
        )}

        {err && !open && <div className="pb"><div className="signin-err">{err}</div></div>}

        <div className="tw">
          <table>
            <thead><tr>
              <th className="txt">Code</th><th className="txt">Name</th><th className="txt">Terms</th>
              <th>Visits</th><th>Signed up</th><th>Converted</th><th>Owed</th><th>Paid</th>
              <th className="txt">Status</th><th className="txt"></th>
            </tr></thead>
            <tbody>
              {!affiliates && <tr><td colSpan={10} className="dim">Loading…</td></tr>}
              {affiliates?.length === 0 && (
                <tr><td colSpan={10} className="dim">No affiliates yet. Create one and share its link.</td></tr>
              )}
              {affiliates?.map((a) => (
                <tr key={a.code}>
                  <td className="txt num">{a.code}</td>
                  <td className="txt">{a.name}{a.note && <div className="faint" style={{ fontSize: 11 }}>{a.note}</div>}</td>
                  <td className="txt">{describeTerms(a)}</td>
                  <td className="num">{a.counts.visits}</td>
                  <td className="num">{a.counts.signups}</td>
                  <td className="num">{a.counts.conversions}</td>
                  {/* Free months are not money and are not printed as if they were. */}
                  <td className="num">{a.tally.months ? `${a.tally.months} mo` : minor(a.tally.owed, a.currency)}</td>
                  <td className="num">{a.tally.months ? "—" : minor(a.tally.paid, a.currency)}</td>
                  <td className="txt">
                    <span className={`pill ${a.status === "active" ? "ok" : "dim"}`}>{a.status}</span>
                  </td>
                  <td className="txt">
                    <select className="in" value={a.status} onChange={(e) => setStatus({ code: a.code, status: e.target.value })}>
                      <option value="active">active</option>
                      <option value="paused">paused</option>
                      <option value="closed">closed</option>
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="ph">
          <h2>Commission ledger<span className="dim">{rewards.length ? `${rewards.length} entries` : ""}</span></h2>
        </div>
        <div className="tw">
          <table>
            <thead><tr>
              <th>Earned</th><th className="txt">Affiliate</th><th className="txt">Rate applied</th>
              <th>Paid by customer</th><th>Commission</th><th className="txt">For</th><th className="txt">Status</th><th className="txt"></th>
            </tr></thead>
            <tbody>
              {rewards.length === 0 && (
                <tr><td colSpan={8} className="dim">Nothing earned yet. Entries appear when a referred account pays.</td></tr>
              )}
              {rewards.map((r) => (
                <tr key={r.id}>
                  <td className="num">{day(r.created_at)}</td>
                  <td className="txt num">{r.affiliate_code}</td>
                  {/* The rate AS IT WAS, copied into the ledger when this was earned. Changing
                      an affiliate's terms today does not move this number. */}
                  <td className="txt">
                    {r.kind === "percent" ? `${Number(r.rate)}%` : r.kind === "free_months" ? `${Number(r.rate)} months` : minor(r.rate * 100, r.currency)}
                  </td>
                  <td className="num">{r.basis_minor == null ? "—" : minor(r.basis_minor, r.currency)}</td>
                  <td className="num">{r.kind === "free_months" ? `${r.amount_minor} mo` : minor(r.amount_minor, r.currency)}</td>
                  <td className="txt faint">{r.period_ref === "first" ? "first payment" : day(r.period_ref)}</td>
                  <td className="txt">
                    <span className={`pill ${r.status === "paid" ? "ok" : r.status === "void" ? "dim" : ""}`}>{r.status}</span>
                  </td>
                  <td className="txt">
                    <select className="in" value={r.status} onChange={(e) => setStatus({ rewardId: r.id, status: e.target.value })}>
                      <option value="owed">owed</option>
                      <option value="paid">paid</option>
                      <option value="void">void</option>
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

/*
 * Payments, and whether the machinery that takes them is switched on.
 *
 * Both, on one screen, on purpose. "No payments yet" and "nobody could have paid" look
 * identical from an empty table and call for completely different mornings, so this screen
 * refuses to show the table without also showing the wiring.
 *
 * Two sets of books are shown side by side: Stripe's, which is authoritative, and ours,
 * written by the webhook. When they disagree the webhook is the reason, and that is worth
 * being able to see rather than deduce.
 */
function AdminPayments() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);

  const load = useCallback(async () => {
    setErr(null);
    try {
      const r = await fetch("/api/admin/payments", { headers: await authHeader() });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not read the payments.");
      setData(body);
    } catch (e) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const day = (v) => (v ? new Date(v).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "—");
  const minor = (v, cur) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return "—";
    if (!cur) return (n / 100).toFixed(2);
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur }).format(n / 100); }
    catch { return `${cur} ${(n / 100).toFixed(2)}`; }
  };

  if (err) return (
    <section className="panel"><div className="pb">
      <div className="signin-err" style={{ marginBottom: 10 }}>{err}</div>
      <button className="btn" onClick={load}>Try again</button>
    </div></section>
  );
  if (!data) return <section className="panel"><div className="pb dim">Loading…</div></section>;

  const { config, counts, price, payments, totals, stripeError, crypto } = data;
  const sc = config.stripe;
  const cc = config.crypto ?? {};

  /*
   * The headline verdict, in one sentence, before any number.
   *
   * A secret key with no price id cannot start a checkout; a price id with no webhook
   * secret takes the money and never writes it down. Both are "half configured" and both
   * are worth naming exactly rather than lumping into a red cross.
   */
  const verdict =
    !sc.secretKey && !sc.priceId ? ["off", "Stripe is not connected. Nobody can pay yet."]
    : !sc.secretKey ? ["off", "No secret key. Checkout cannot start."]
    : !sc.priceId ? ["off", "No price set. Checkout has nothing to sell."]
    : !sc.webhookSecret ? ["warn", "Payments can be taken, but nothing will be recorded."]
    : sc.mode === "test" ? ["test", "Connected to Stripe in test mode. No real money moves."]
    : ["on", "Connected to Stripe and taking live payments."];

  return (
    <>
      <section className="panel">
        <div className="ph">
          <h2>Payment setup</h2>
          <div className="admin-set">
            {sc.mode && <span className={`badge ${sc.mode === "live" ? "live" : sc.mode === "test" ? "test" : "neutral"}`}>{sc.mode}</span>}
            {!sc.configured && <span className="badge off">not connected</span>}
            <button className="btn ghost" onClick={load}>Refresh</button>
          </div>
        </div>
        <div className="pb">
          <p style={{ margin: "0 0 12px", fontSize: 13, fontWeight: 600, color: `var(--${verdict[0] === "on" ? "ok" : verdict[0] === "warn" || verdict[0] === "test" ? "warn" : "bad"})` }}>
            {verdict[1]}
          </p>

          <div className="admin-status">
            <div className="row">
              <span className={`dot ${sc.secretKey ? "on" : "off"}`} />
              <div className="what">
                <b>Secret key {sc.secretKey ? "set" : "missing"}</b>
                <span><code>STRIPE_SECRET_KEY</code> — lets the server create a checkout and read what has been paid.</span>
              </div>
            </div>
            <div className="row">
              <span className={`dot ${sc.priceId ? "on" : "off"}`} />
              <div className="what">
                <b>Price {sc.priceId ? "set" : "missing"}</b>
                <span>
                  <code>STRIPE_PRICE_ID</code> — what a subscription costs.{" "}
                  {price ? <>Currently <b>{minor(price.amount_minor, price.currency)}</b> per {price.intervalCount > 1 ? `${price.intervalCount} ` : ""}{price.interval}{price.product ? ` · ${price.product}` : ""}.</>
                    : "Held on the server so a price cannot be sent from a browser."}
                </span>
              </div>
            </div>
            <div className="row">
              <span className={`dot ${sc.webhookSecret ? "on" : "warn"}`} />
              <div className="what">
                <b>Webhook secret {sc.webhookSecret ? "set" : "missing"}</b>
                <span>
                  <code>STRIPE_WEBHOOK_SECRET</code> — how we verify Stripe is really Stripe.
                  {!sc.webhookSecret && " Without it every delivery is refused, so a customer could pay and still not be given access."}
                </span>
              </div>
            </div>
            <div className="row">
              <span className={`dot ${cc.configured ? "on" : cc.apiKey || cc.projectId ? "warn" : "off"}`} />
              <div className="what">
                <b>Crypto {cc.configured ? "set up" : cc.apiKey || cc.projectId ? "half set up" : "not set up"}</b>
                <span>
                  <code>CREGIS_PROJECT_ID</code>, <code>CREGIS_API_KEY</code> and <code>CREGIS_BASE_URL</code>, plus{" "}
                  <code>CREGIS_PRICE_AMOUNT</code> and <code>CREGIS_GRANT_DAYS</code> to say what a payment buys.
                  {cc.plan
                    ? <> Currently <b>{cc.plan.amount} {cc.plan.currency}</b> for <b>{cc.plan.days} days</b>.</>
                    : cc.apiKey ? " Keys are set but the price and length are not, so checkout refuses rather than invent one." : ""}
                </span>
              </div>
            </div>
            {/*
              * Informational when unset, not a warning.
              *
              * Cregis CAN allowlist the calling address, and this host has none it keeps —
              * but whether that check is enforced is a property of the Cregis account, and
              * on the sibling product it was waived. An amber "not set" here would send an
              * operator hunting for a relay they may never need.
              */}
            {cc.configured && (
              <div className="row">
                <span className={`dot ${cc.relay ? (cc.relaySecret ? "on" : "warn") : "on"}`} />
                <div className="what">
                  <b>Fixed-IP relay {cc.relay ? (cc.relaySecret ? "set" : "half set — will 401") : "not in use"}</b>
                  <span>
                    <code>CREGIS_RELAY_URL</code> and <code>CREGIS_RELAY_SECRET</code>, both optional. Only needed if
                    Cregis enforces its IP allowlist on this account — this host has no address it keeps.
                    {cc.relay && !cc.relaySecret && " The URL is set without its secret, so the relay will refuse the call with a 401."}
                    {!cc.relay && " If a checkout ever fails with \"the IP is not added to the whitelist\", the credentials are fine — do not rotate them, and do not allowlist the address in the message, because it rotates. Raise it with Cregis."}
                  </span>
                </div>
              </div>
            )}
            <div className="row">
              <span className={`dot ${config.email.configured ? "on" : "warn"}`} />
              <div className="what">
                <b>Email {config.email.configured ? "set up" : "not set up"}</b>
                <span>
                  <code>RESEND_API_KEY</code> and <code>NEXUS_EMAIL_FROM</code> — receipts, trial reminders and payment-failure notices.
                  {!config.email.configured && " Nothing is being sent."}
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="ph"><h2>Money<span className="sub">Stripe's record, not ours</span></h2></div>
        <div className="admin-metrics">
          <div className="metric"><label>Recurring / month</label>
            <b className={totals?.mrr_minor ? "ok" : "faint"}>{totals?.mrr_minor != null ? minor(totals.mrr_minor, totals.mrrCurrency) : "—"}</b>
            <span className="sub">{counts.active} active × the plan price. Not a forecast.</span></div>
          <div className="metric"><label>Collected</label>
            <b className={totals?.collected_minor ? "" : "faint"}>
              {totals?.mixedCurrencies ? "mixed" : totals?.collected_minor != null ? minor(totals.collected_minor, totals.collectedCurrency) : "—"}
            </b>
            <span className="sub">{totals?.shown ? `Across the last ${totals.shown} invoices` : "No invoices yet"}</span></div>
          <div className="metric"><label>Active subs</label><b className={counts.active ? "ok" : "faint"}>{counts.active}</b>
            <span className="sub">{counts.onStripe} linked to Stripe</span></div>
          <div className="metric"><label>Past due</label><b className={counts.past_due ? "bad" : "faint"}>{counts.past_due}</b>
            <span className="sub">Payment failed, still in retry</span></div>
          <div className="metric"><label>Trialing</label><b>{counts.trialing}</b>
            <span className="sub">Not yet paying</span></div>
          <div className="metric"><label>Cancelled</label><b className="faint">{counts.canceled}</b>
            <span className="sub">Were paying, stopped</span></div>
        </div>
      </section>

      <section className="panel">
        <div className="ph">
          <h2>Recent invoices<span className="sub">{payments.length ? `${payments.length} most recent` : ""}</span></h2>
        </div>
        {stripeError && <div className="pb"><div className="signin-err" style={{ margin: 0 }}>{stripeError}</div></div>}

        {/*
          * The empty state sits OUTSIDE the table, not in a cell spanning it.
          *
          * .tw scrolls horizontally so a wide table survives a phone, and anything inside
          * it inherits that width — a centred message in a colspan cell ends up centred on
          * the TABLE and half off the screen. Measured at 390px, where it was clipped.
          */}
        {payments.length === 0 ? (
          <div className="admin-empty">
            {!sc.configured
              ? <><b>No payments, because payment is not switched on</b>
                  The code is all here — checkout, the billing portal and the webhook.
                  It needs the keys above before anybody can pay.</>
              : <><b>No invoices yet</b>
                  Stripe is connected and working. Nobody has been billed so far.</>}
          </div>
        ) : (
        <div className="tw">
          <table>
            <thead><tr>
              <th>Date</th><th className="txt">Invoice</th><th className="txt">Customer</th>
              <th>Amount</th><th>Paid</th><th className="txt">For</th><th className="txt">Status</th><th className="txt"></th>
            </tr></thead>
            <tbody>
              {payments.map((r) => (
                <tr key={r.id}>
                  <td className="num">{day(r.created)}</td>
                  <td className="txt num">{r.number || "—"}</td>
                  <td className="txt">{r.email || <span className="faint">—</span>}</td>
                  <td className="num">{minor(r.amount_due_minor, r.currency)}</td>
                  <td className="num">{minor(r.amount_paid_minor, r.currency)}</td>
                  <td className="txt faint">{r.reason === "subscription_create" ? "first payment" : r.reason === "subscription_cycle" ? "renewal" : r.reason || "—"}</td>
                  <td className="txt">
                    <span className={`pill ${r.status === "paid" ? "ok" : r.status === "open" ? "warn" : r.status === "uncollectible" || r.status === "void" ? "bad" : "dim"}`}>{r.status || "—"}</span>
                  </td>
                  <td className="txt">
                    {/* Stripe's own hosted invoice. Opening the real thing beats reproducing it badly. */}
                    {r.url ? <a href={r.url} target="_blank" rel="noreferrer noopener">View</a> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        )}
      </section>

      <section className="panel">
        <div className="ph">
          <h2>Crypto payments<span className="sub">Cregis · one-off, does not renew</span></h2>
          {crypto?.counts?.underpaid > 0 && <span className="badge off">{crypto.counts.underpaid} underpaid</span>}
        </div>
        {!crypto?.orders?.length ? (
          <div className="admin-empty">
            {cc.configured
              ? <><b>No crypto payments yet</b>Cregis is connected. Nobody has started a crypto checkout so far.</>
              : <><b>No crypto payments, because crypto is not switched on</b>
                  The checkout, the callback and the ledger are all here. They need the keys above.</>}
          </div>
        ) : (
          <div className="tw">
            <table>
              <thead><tr>
                <th>Started</th><th className="txt">Order</th><th>Asked</th><th>Paid</th>
                <th>Buys</th><th>Paid at</th><th className="txt">Status</th>
              </tr></thead>
              <tbody>
                {crypto.orders.map((o) => (
                  <tr key={o.id}>
                    <td className="num">{day(o.created_at)}</td>
                    <td className="txt num">{o.cregis_order_id || <span className="faint">{o.id.slice(0, 8)}</span>}</td>
                    <td className="num">{o.amount} {o.currency}</td>
                    {/* Shown beside what was asked, because the interesting row is the one
                        where they differ — an underpayment somebody has to deal with. */}
                    <td className="num">{o.paid_amount ? `${o.paid_amount} ${o.currency}` : "—"}</td>
                    <td className="num">{o.grants_days}d</td>
                    <td className="num">{o.paid_at ? day(o.paid_at) : "—"}</td>
                    <td className="txt">
                      <span className={`pill ${o.status === "paid" ? "ok" : o.status === "underpaid" || o.status === "failed" ? "bad" : "dim"}`}>{o.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function AdminRow({ row, busy, onSet, onSaved }) {
  const [open, setOpen] = useState(false);
  const sub = row.sub;
  const state = accessState(sub);
  const live = hasAccess(sub);
  const [status, setStatus] = useState(sub?.status ?? "none");
  const [ends, setEnds] = useState(sub?.current_period_end ? sub.current_period_end.slice(0, 10) : "");
  const day = (v) => (v ? new Date(v).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "—");
  const left = daysLeft(sub);

  /*
   * A trial with nothing imported is the one to ring.
   *
   * Eleven days into fourteen with no fills is somebody who never got started, and no
   * subscription row shows that. It is the single most useful thing on this screen.
   */
  const cold = state === "trialing" && row.fills === 0;

  return (
    <>
      <tr className={cold ? "admin-cold" : undefined}>
        <td className="txt">
          <button className="linklike admin-name" onClick={() => setOpen((v) => !v)}>
            {row.crm?.full_name || row.email}
          </button>
          {row.crm?.firm && <div className="faint">{row.crm.firm}</div>}
          {row.crm?.full_name && <div className="faint">{row.email}</div>}
        </td>
        <td className="txt"><span className="pill dim">{(row.crm?.stage ?? "new").replace("_", " ")}</span></td>
        <td className="txt">
          <span className={`pill ${live ? "ok" : state === "none" ? "dim" : "bad"}`}>{state.replace("_", " ")}</span>
        </td>
        <td className="num">
          {/* Blank is open-ended, not missing. Said in words so nobody reads it as a gap. */}
          {sub?.current_period_end ? day(sub.current_period_end) : (live ? "Open-ended" : "—")}
          {left !== null && <span className="faint"> · {left}d</span>}
        </td>
        <td className="num">
          {row.fills === 0 ? <span className={cold ? "bad" : "faint"}>none</span> : row.fills.toLocaleString()}
        </td>
        <td className="num">{day(row.createdAt)}</td>
        <td className="num">{day(row.lastSignInAt)}</td>
        <td className="txt">
          <div className="admin-set">
            <select className="cell" value={status} onChange={(e) => setStatus(e.target.value)} aria-label={`Access for ${row.email}`}>
              {["none", "trialing", "active", "past_due", "canceled"].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
            <input className="cell" type="date" value={ends} onChange={(e) => setEnds(e.target.value)}
              title="Leave blank for open-ended" aria-label={`Runs until, for ${row.email}`} />
            <button className="btn" disabled={busy} onClick={() => onSet(row, status, ends ? `${ends}T23:59:59Z` : null)}>
              {busy ? "…" : "Save"}
            </button>
          </div>
        </td>
      </tr>
      {open && <AdminNotes row={row} onSaved={onSaved} onClose={() => setOpen(false)} />}
    </>
  );
}

/*
 * The desk's own notes on somebody. Internal, and the customer has no way to read them:
 * the table has no row level security policy at all, so nothing but the server reaches it.
 */
function AdminNotes({ row, onSaved, onClose }) {
  const crm = row.crm ?? {};
  const [d, setD] = useState({
    fullName: crm.full_name ?? "", firm: crm.firm ?? "", phone: crm.phone ?? "",
    stage: crm.stage ?? "new", notes: crm.notes ?? "",
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const set = (k) => (e) => setD((x) => ({ ...x, [k]: e.target.value }));

  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/admin/customer", {
        method: "POST", headers: await authHeader(),
        body: JSON.stringify({ userId: row.id, ...d }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not save that.");
      await onSaved();
      onClose();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <tr className="admin-notes">
      <td colSpan={8}>
        <div className="admin-notes-in">
          <div className="fg c2">
            <F label="Name"><input className="in" value={d.fullName} onChange={set("fullName")} placeholder="Who you deal with" /></F>
            <F label="Firm"><input className="in" value={d.firm} onChange={set("firm")} /></F>
            <F label="Phone"><input className="in" value={d.phone} onChange={set("phone")} placeholder="+44 …" /></F>
            <F label="Stage" hint="Where they are with you — not the same as whether their subscription is live">
              <select className="in" value={d.stage} onChange={set("stage")}>
                {STAGES.map((v) => <option key={v} value={v}>{v.replace("_", " ")}</option>)}
              </select>
            </F>
          </div>
          <F label="Notes" hint="Internal. The customer cannot see this.">
            <textarea className="in" rows={4} value={d.notes} onChange={set("notes")}
              placeholder="What they trade, what they asked for, what you promised." />
          </F>
          {err && <div className="signin-err">{err}</div>}
          <div className="admin-set">
            <button className="btn" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save notes"}</button>
            <button className="btn ghost" onClick={onClose}>Close</button>
          </div>
        </div>
      </td>
    </tr>
  );
}

/*
 * Signed in is not the same as subscribed.
 *
 * Nexus decides its own access now, rather than only existing for people NordStar Pro had
 * already vetted. Anyone can hold an account here; what an account holds is a separate
 * question, and this is where it is asked.
 *
 * A refusal never touches the data. Somebody whose trial ran out still owns every fill
 * they imported — they cannot open the desk until they subscribe, and the moment they do
 * it is all exactly where they left it. Saying so on the screen is the difference between
 * a payment prompt and a threat.
 */
function Gate({ user }) {
  const [sub, setSub] = useState(undefined);
  const [err, setErr] = useState(null);
  const [login, setLogin] = useState(undefined);   // undefined while loading, null if none

  const reload = useCallback(() => {
    setErr(null);
    db.loadSubscription().then(setSub).catch((e) => { setErr(e.message); setSub(null); });
  }, []);
  useEffect(reload, [reload]);

  const [mfa, setMfa] = useState(undefined);       // undefined while loading

  const reloadLogin = useCallback(() => {
    db.loadMyLogin?.().then((r) => setLogin(r ?? null)).catch(() => setLogin(null));
  }, []);
  useEffect(() => { reloadLogin(); }, [reloadLogin]);

  const reloadMfa = useCallback(() => {
    if (!auth.mfa) { setMfa({ factors: [], level: { current: null, next: null } }); return; }
    Promise.all([auth.mfa.factors(), auth.mfa.level()])
      .then(([factors, level]) => setMfa({ factors, level }))
      // A failed MFA lookup must not become a lock-out. If we cannot tell, we let them
      // through to the same desk they would have reached a minute ago, rather than refusing
      // somebody their own book over a network blip.
      .catch(() => setMfa({ factors: [], level: { current: null, next: null } }));
  }, []);
  useEffect(() => { reloadMfa(); }, [reloadMfa]);

  if (sub === undefined && !err) return <div className="auth dim">Checking your subscription…</div>;
  if (login === undefined && !err) return <div className="auth dim">Checking your account…</div>;

  /*
   * BEFORE THE DESK, NOT BESIDE IT.
   *
   * The first password was typed by an admin, so two people know it and only one of them
   * chose it. Until it is replaced the account holds a credential that is, in the plainest
   * sense, shared — so this stands in front of the book rather than being a prompt the
   * client can dismiss and forget.
   *
   * Checked here and not only at sign-in: a client who closes the tab halfway and comes
   * back on a live session would otherwise walk straight past it.
   */
  if (login?.must_change_password) return <MustChangePassword onDone={async () => reloadLogin()} />;

  if (mfa === undefined && !err) return <div className="auth dim">Checking your account…</div>;

  /*
   * THE CODE, BEFORE THE BOOK.
   *
   * `next` above `current` is Supabase saying: this account has a verified second factor and
   * this session has not used it yet. Nothing else is a reliable signal — a session can be
   * resumed from storage days later, long past the sign-in that created it.
   */
  if (mfa?.level?.next === "aal2" && mfa.level.current === "aal1" && mfa.factors.length) {
    return <TotpChallenge factor={mfa.factors[0]} onDone={async () => { reloadMfa(); }} />;
  }

  /*
   * Enrolment is required of accounts the desk has issued a login to, and offered to the
   * rest.
   *
   * Not everybody at once, deliberately. Forcing it on every account the moment this ships
   * includes whoever is holding the admin screens — and an admin who cannot get in has no
   * second route, because the thing that fixes a locked-out client IS the admin screen.
   * Clients first, then tighten this line once the desk itself is enrolled.
   */
  if (login && mfa && mfa.factors.length === 0) {
    return <EnrolTotp onDone={async () => { reloadMfa(); }} />;
  }

  /*
   * A failed lookup is not a refusal.
   *
   * If the database cannot be reached, the honest answer is "we could not check", not "you
   * do not have access" — locking a paying customer out of their own book because of a
   * network blip is the worse of the two mistakes by a distance.
   */
  if (err) return (
    <SignInPage>
      <div className="signin-card">
        <h2>Couldn't check your subscription</h2>
        <p className="lede">This is on us, not on your account. Nothing has changed and your data is untouched.</p>
        <div className="signin-err">{err}</div>
        <button className="btn full" onClick={reload}>Try again</button>
        <button type="button" className="linklike" onClick={() => auth.signOut()}>Sign out</button>
      </div>
    </SignInPage>
  );

  if (!hasAccess(sub)) return <Locked user={user} sub={sub} onChanged={reload} />;
  return <Tracker user={user} sub={sub} />;
}

// What somebody sees when they are signed in but hold nothing.
function Locked({ user, sub, onChanged }) {
  const state = accessState(sub);
  const copy = LOCKED_COPY[state] ?? LOCKED_COPY.none;

  return (
    <SignInPage>
      <div className="signin-card">
        <h2>{copy.title}</h2>
        <p className="lede">{copy.body}</p>

        <Subscribe />
        <PayWithCrypto />

        <div className="signin-or"><span>or use a code</span></div>
        <RedeemCode onDone={onChanged} />

        <p className="note">
          Signed in as {user.email}. Your data is safe either way — nothing here deletes anything.
        </p>
        <button type="button" className="linklike" onClick={() => auth.signOut()}>Sign out</button>
      </div>
    </SignInPage>
  );
}

/*
 * Pay by card.
 *
 * Falls back to an address rather than a dead button: until Stripe is configured the
 * endpoint says so, and somebody who wants to pay gets a way to, instead of a control that
 * does nothing and teaches them the product is half-finished.
 */
function Subscribe() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/checkout", { method: "POST", headers: await authHeader() });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not start checkout.");
      // Stripe's page, not ours. Card details never touch this application.
      window.location.href = body.url;
    } catch (e) { setErr(e.message); setBusy(false); }
  };

  return (
    <>
      <button type="button" className="btn full portal-sso" onClick={go} disabled={busy} style={{ marginTop: 8 }}>
        {busy ? "Opening…" : "Subscribe by card"}
      </button>
      {err && <div className="signin-err">{err}</div>}
    </>
  );
}

/*
 * Pay in crypto.
 *
 * Sits beside the card button rather than behind a toggle: a desk that pays this way
 * usually only pays this way, and making them hunt for it is a lost sale. Like the card
 * button it falls back to an address rather than a dead control — until Cregis is
 * configured the endpoint says so, and somebody who wants to pay gets a way to.
 */
function PayWithCrypto() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/crypto-checkout", { method: "POST", headers: await authHeader() });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not start that payment.");
      // Cregis's hosted page, not ours. No wallet, key or address touches this application.
      window.location.href = body.url;
    } catch (e) { setErr(e.message); setBusy(false); }
  };

  return (
    <>
      <button type="button" className="btn full alt" onClick={go} disabled={busy} style={{ marginTop: 6 }}>
        {busy ? "Opening…" : "Pay with crypto"}
      </button>
      {/* Said before they commit, because a crypto payment does not renew itself and
          somebody expecting a subscription would be surprised when it simply ran out. */}
      <p className="note" style={{ margin: "4px 0 0" }}>
        A one-off payment for a fixed period — it does not renew, so nothing is taken again.
      </p>
      {err && <div className="signin-err">{err}</div>}
    </>
  );
}

/*
 * Redeem an access code.
 *
 * The same door whether somebody bought a code, was given one at a meeting, or is coming
 * back after a lapse. Deliberately on this screen and not buried in settings: the person
 * holding a code is by definition somebody who cannot get in yet.
 */
function RedeemCode({ onDone }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [ok, setOk] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    const tidy = normaliseCode(code);
    // Checked here as well as on the server, so an obvious typo costs a glance rather
    // than a round trip. The server checks it again regardless; this is courtesy.
    if (!looksLikeCode(tidy)) { setErr(CODE_REFUSAL_COPY.bad_shape); return; }
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/redeem", {
        method: "POST", headers: await authHeader(), body: JSON.stringify({ code: tidy }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "That did not work. Please try again.");
      setOk(body.days);
      await onDone();
    } catch (e2) { setErr(e2.message); } finally { setBusy(false); }
  };

  if (ok) return <p className="note ok">Code accepted — {ok} days of access added.</p>;

  return (
    <form onSubmit={submit} className="redeem">
      <F label="Access code">
        <input className="in" value={code} placeholder="NXS-4KFP-9TQX" autoComplete="off"
          spellCheck={false} onChange={(e) => { setCode(e.target.value); setErr(null); }} />
      </F>
      {err && <div className="signin-err">{err}</div>}
      <button className="btn full" disabled={busy || !code.trim()}>
        {busy ? "Checking…" : "Redeem code"}
      </button>
    </form>
  );
}

/*
 * Proof of who is asking, for our own endpoints.
 *
 * The access token, not a cookie: the browser talks to a serverless function on this
 * domain, which verifies the token with Supabase before writing anything. The row is not
 * writable from here at all, which is the point — the server is the only thing that can
 * grant a trial, so it is the only thing that can be wrong about one.
 */
async function authHeader() {
  const token = await auth.accessToken();
  return { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

// The desk's front door: navy brand panel beside the form, stacking on a phone.
function SignInPage({ children }) {
  return (
    <div className="signin">
      <aside className="signin-brand">
        <div className="brand-top">
          <div className="mark">N</div>
          <div>
            <h1>Nexus <span>RAMP</span></h1>
            <p className="desk">Risk and Margin Platform</p>
          </div>
        </div>
        <p className="tagline">Build opportunities with calculated risks.</p>
      </aside>
      <main className="signin-form">{children}</main>
    </div>
  );
}

// Sign-in only: accounts are created by invitation, so there is no sign-up here.
function SignIn() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  /*
   * PUBLIC SIGN-UP IS CLOSED.
   *
   * There used to be a third mode here, "up", and a link inviting anybody to make an
   * account. Nexus accounts are issued by the desk now — a client is created on the admin
   * Logins tab, which makes the account, grants access and draws the six-digit id in one
   * press — so a public form that mints accounts is a second door onto a product nobody can
   * buy through it. It also still advertised a fourteen-day trial that was withdrawn.
   *
   * Removed rather than hidden: a form that is merely not linked is a form that still posts.
   */
  const [mode, setMode] = useState("in");     // "in" | "forgot"
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [sent, setSent] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      if (mode === "forgot") { await auth.sendReset(email); setSent(true); }
      /*
       * BOTH DOORS, open at once.
       *
       * Clients are being moved from an email address to a six-digit id the desk issues, and
       * a transition where only the new door works is one where somebody is locked out of a
       * live book because their id was typed wrongly into a spreadsheet. So the box takes
       * either, told apart by shape — six digits is an id, anything with an @ is an address —
       * and the email path below is exactly the one that has always run.
       */
      else if (looksLikeLoginId(email)) await auth.signInWithId(normaliseLoginId(email), password);
      else await auth.signIn(email, password);
    } catch (e2) {
      /*
       * Translated rather than passed through. Supabase writes for whoever is building the
       * thing; this is read by somebody trying to get to their book before the open.
       */
      setErr(authErrorCopy(e2.message, mode));
    } finally { setBusy(false); }
  };

  const withGoogle = async () => {
    setBusy(true); setErr(null);
    try { await auth.signInWithGoogle(); }
    // Through the same translator as the email path: `err` is copy here, not a raw string,
    // and a bare message would render an empty red box.
    catch (e2) { setErr(authErrorCopy(e2.message, mode)); setBusy(false); }
  };

  if (sent) return (
    <form className="signin-card" onSubmit={(e) => e.preventDefault()}>
      <h2>Check your email</h2>
      <p className="lede">
        If an account exists for <b>{email}</b>, a reset link is on its way.
      </p>
      <p className="note">Look in spam if it doesn't arrive within a few minutes.</p>
      <button type="button" className="btn full" onClick={() => { setSent(false); setMode("in"); }}>Back to sign in</button>
    </form>
  );

  return (
    <form className="signin-card" onSubmit={submit}>
      <h2>{mode === "in" ? "Sign in" : "Reset your password"}</h2>
      <p className="lede">
        {mode === "in" ? "Your Nexus RAMP account — nothing else needed."
          : "We'll email you a link to set a new password."}
      </p>

      {/* On sign-up as well as sign-in: with Google there is no difference between the
          two — the first time you use it, it makes the account. Offering it only to
          people who already have one is offering it only to people who do not need it.
          Google through Supabase, incidentally, not a hop through another product. */}
      {mode !== "forgot" && (
        <>
          <button type="button" className="btn full google-sso" onClick={withGoogle} disabled={busy}>
            <GoogleMark />Continue with Google
          </button>
          <div className="signin-or"><span>or use your email</span></div>
        </>
      )}

      {/*
        * `type="text"`, not `type="email"`.
        *
        * A six-digit login id is not a valid email address, and the browser's own validation
        * refuses to submit the form — with a tooltip about an @ sign, on a field that now
        * legitimately takes a number. The shape is checked in submit() where the two doors
        * are told apart; the input must not second-guess it.
        */}
      <F label={mode === "in" ? "Login ID or email" : "Email"}>
        <input className="in" type={mode === "in" ? "text" : "email"} autoComplete="username" required autoFocus
          inputMode={mode === "in" ? "text" : "email"}
          placeholder={mode === "in" ? "100001 or you@firm.com" : "you@firm.com"}
          value={email} onChange={(e) => setEmail(e.target.value)} />
      </F>
      {mode !== "forgot" && (
        <F label="Password">
          <PasswordField autoComplete="current-password"
            value={password} onChange={(e) => setPassword(e.target.value)} />
        </F>
      )}
      {/*
        * An error we caused reads differently from one they caused. Same box, different
        * opening — being told to check your details when the fault is at our end is how a
        * customer concludes the product is blaming them for its own outage.
        */}
      {err && (
        <div className="signin-err">
          {err.ours && <b style={{ display: "block", marginBottom: 2 }}>This one is on us.</b>}
          {err.text}
        </div>
      )}
      <button className="btn full" disabled={busy}>
        {busy ? "Please wait…" : mode === "in" ? "Sign in" : "Email me a reset link"}
      </button>
      <button type="button" className="linklike" onClick={() => { setMode(mode === "in" ? "forgot" : "in"); setErr(null); }}>
        {mode === "in" ? "Forgotten your password?" : "Back to sign in"}
      </button>

      {/*
        * No way in from here, and that is the point.
        *
        * Accounts are issued by the desk. Somebody who has not been given a login has
        * nothing to type into this form, so the honest thing is to say who to ask rather
        * than offer a sign-up that would create an account they cannot use anyway.
        */}
      {mode === "in" && (
        <p className="signin-trial">
          No login yet? Your account manager issues them — ask them for your six-digit ID.
        </p>
      )}
    </form>
  );
}

/*
 * Nexus signs its own people in.
 *
 * What used to be here: the portal's address, a "Continue with NordStar Pro" button, a
 * Google button that went to NordStar Pro's Google flow rather than ours, and a fetch
 * asking the portal whether a trial was open. All of it existed because identity lived
 * somewhere else and had to be carried across. It does not any more.
 *
 * Nothing on this screen now knows NordStar Pro exists.
 */

// Shown after following a reset link.
function NewPassword({ onDone }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const tooShort = password.length > 0 && password.length < 8;
  const mismatch = again.length > 0 && password !== again;

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try { await auth.setPassword(password); onDone(); }
    catch (e2) { setErr(e2.message); }
    finally { setBusy(false); }
  };

  return (
    <form className="signin-card" onSubmit={submit}>
      <h2>Choose a new password</h2>
      <p className="lede">At least 8 characters.</p>
      <F label="New password">
        <PasswordField autoComplete="new-password" autoFocus
          value={password} onChange={(e) => setPassword(e.target.value)} />
      </F>
      <F label="Repeat it">
        <PasswordField autoComplete="new-password"
          value={again} onChange={(e) => setAgain(e.target.value)} />
      </F>
      {tooShort && <div className="signin-err warn">Too short — use at least 8 characters.</div>}
      {mismatch && <div className="signin-err warn">The two passwords don't match.</div>}
      {err && <div className="signin-err">{err}</div>}
      <button className="btn full" disabled={busy || tooShort || mismatch || !password}>
        {busy ? "Saving…" : "Save password"}
      </button>
    </form>
  );
}

// ---------- phone layout ----------
// On a phone a twelve-column table can't stay a table, so each row becomes a
// card (see .tw in the stylesheet). A figure on its own card means nothing
// without its heading, so every cell borrows the text of the column above it.
// Doing it here rather than in the markup gives it to every table at once,
// including any added later.
function useCardLabels() {
  useEffect(() => {
    for (const t of document.querySelectorAll(".tw table")) {
      const head = t.tHead?.rows[t.tHead.rows.length - 1];
      if (!head) continue;
      const names = [...head.cells].map((c) => c.textContent.trim());
      // Which column names the card. The product is what a trader looks for;
      // where a table has none, the account or instrument does the job.
      let title = names.findIndex((h) => /^product$/i.test(h));
      if (title < 0) title = names.findIndex((h) => /^(broker|instrument|symbol|name|account)$/i.test(h));
      for (const body of t.tBodies) {
        for (const r of body.rows) {
          // Rows that span columns (totals, notes, a spread's legs) have no
          // one heading per cell, so they are left as they are.
          if ([...r.cells].some((c) => c.colSpan > 1)) continue;
          [...r.cells].forEach((c, i) => {
            if (names[i]) c.setAttribute("data-l", names[i]);
            if (i === title) c.setAttribute("data-card-title", "");
          });
        }
      }
    }
  });
}

// ---------- edit, then save ----------
// Settings panels hold what you type until you press Save. A margin on its way
// to 3000 passes through "3", and a figure like that reaching the risk engine
// would show a margin call that isn't real. Save also gives you something to
// press when you are done, and Discard a way back.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function useDraft(source) {
  const [draft, setDraft] = useState(source);
  const dirty = !same(draft, source);
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;
  // Adopt changes made elsewhere (an import adding products) only while this
  // panel has nothing unsaved of its own.
  useEffect(() => { if (!dirtyNow.current) setDraft(source); }, [source]);
  return [draft, setDraft, dirty, () => setDraft(source)];
}

// Panels with unsaved edits register here so leaving the tab can warn first.
const DirtyCtx = createContext({ mark: () => {} });
function useDirtyFlag(id, dirty) {
  const { mark } = useContext(DirtyCtx);
  useEffect(() => { mark(id, dirty); return () => mark(id, false); }, [id, dirty, mark]);
}

function SaveBar({ dirty, onSave, onDiscard, savedNote }) {
  return (
    <div className={`savebar ${dirty ? "dirty" : ""}`}>
      <span className="state">{dirty ? "Unsaved changes" : savedNote || "No changes to save"}</span>
      <span className="gap" />
      <button type="button" className="btn ghost" disabled={!dirty} onClick={onDiscard}>Discard</button>
      <button type="button" className="btn" disabled={!dirty} onClick={onSave}>Save changes</button>
    </div>
  );
}

// ---------- dialogs ----------
// One place for "are you sure". The browser's own confirm box can't show what is
// about to go, can't offer the backup alongside the question, and looks like a
// script error; this asks properly and returns { ok, checked }.
const ConfirmCtx = createContext(async () => ({ ok: false, checked: false }));
const useConfirm = () => useContext(ConfirmCtx);

function ConfirmHost({ children }) {
  const [q, setQ] = useState(null);
  const ask = useCallback((opts) => new Promise((resolve) => setQ({ ...opts, resolve })), []);
  const close = useCallback((val) => setQ((cur) => { cur?.resolve(val); return null; }), []);
  return (
    <ConfirmCtx.Provider value={ask}>
      {children}
      {q && <ConfirmDialog q={q} close={close} />}
    </ConfirmCtx.Provider>
  );
}

function ConfirmDialog({ q, close }) {
  const [checked, setChecked] = useState(!!q.checkbox?.defaultChecked);
  const go = useRef(null);
  const cancel = () => close({ ok: false, checked: false });
  useEffect(() => { go.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); close({ ok: false, checked: false }); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
        <div className={`modal-h ${q.tone === "danger" ? "danger" : ""}`}>
          <h3 id="dlg-title">{q.title}</h3>
        </div>
        <div className="modal-b">
          {q.body && <p>{q.body}</p>}
          {q.detail && <p className="detail">{q.detail}</p>}
          {q.checkbox && (
            <label className="check">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              <span>{q.checkbox.label}</span>
            </label>
          )}
        </div>
        <div className="modal-f">
          <button type="button" className="btn ghost" onClick={cancel}>{q.cancelLabel || "Cancel"}</button>
          <button type="button" ref={go} className={`btn ${q.tone === "danger" ? "danger" : ""}`}
            onClick={() => close({ ok: true, checked })}>{q.confirmLabel || "Confirm"}</button>
        </div>
      </div>
    </div>
  );
}

function Tracker({ user }) {
  const [settings, setSettings] = useState(null);
  const [fills, setFills] = useState([]);
  const [tab, setTab] = useState("dash");
  const ask = useConfirm();
  useCardLabels();
  // Which settings panels have edits that haven't been saved.
  const unsaved = useRef(new Set());
  const mark = useCallback((id, on) => { if (on) unsaved.current.add(id); else unsaved.current.delete(id); }, []);
  const dirtyApi = useMemo(() => ({ mark }), [mark]);
  // Switching tabs unmounts the panel, so ask before the edits go with it.
  const goTab = async (next) => {
    if (next !== tab && unsaved.current.size) {
      const n2 = unsaved.current.size;
      const { ok } = await ask({
        title: "Leave without saving?",
        body: `${n2} panel${n2 === 1 ? " has" : "s have"} changes you haven't saved. Leaving this tab discards ${n2 === 1 ? "them" : "them all"}.`,
        detail: "Nothing has reached your positions or risk figures yet.",
        confirmLabel: "Discard and leave", tone: "danger",
      });
      if (!ok) return;
      unsaved.current.clear();
    }
    setTab(next);
  };
  const [saveState, setSaveState] = useState("saved");
  const [loadErr, setLoadErr] = useState(null);
  const firstSave = useRef(true);
  const reloadFills = async () => setFills((await db.loadFills()).map((f) => ({ ...f, broker: f.broker || "default" })));

  useEffect(() => {
    (async () => {
      try { setSettings(migrate(await db.loadSettings())); await reloadFills(); }
      catch (e) { setLoadErr(e.message); }
    })();
  }, [user?.id]);

  useEffect(() => {
    if (!settings) return;
    if (firstSave.current) { firstSave.current = false; return; }
    setSaveState("saving");
    const t = setTimeout(async () => {
      try { await db.saveSettings(settings); setSaveState("saved"); } catch (e) { setSaveState("error"); console.error(e); }
    }, 700);
    return () => clearTimeout(t);
  }, [settings]);

  // Every broker and product seen in fills gets a settings entry.
  useEffect(() => {
    if (!settings) return;
    const ids = new Set(settings.brokers.map((b) => b.id));
    const traded = fills.filter((f) => !f.is_leg);   // spread legs aren't products in their own right
    const newBrokers = [...new Set(traded.map((f) => f.broker))].filter((id) => !ids.has(id));
    const missing = traded.filter((f) => { const b = settings.brokers.find((x) => x.id === f.broker); return b && !b.products?.[f.product]; });
    if (!newBrokers.length && !missing.length) return;
    setSettings((s) => {
      const brokers = [...s.brokers, ...newBrokers.map((id) => ({ ...NEW_BROKER, method: "fixed", id, name: id === "default" ? "Main account" : id }))].map((b) => {
        const add = [...new Set(traded.filter((f) => f.broker === b.id && !b.products?.[f.product]).map((f) => f.product))];
        return add.length ? { ...b, products: { ...b.products, ...Object.fromEntries(add.map((p) => [p, { size: b.method === "leverage" ? 100 : 1000, margin: 0, lev: "", note: "" }])) } } : b;
      });
      return { ...s, brokers };
    });
  }, [fills, settings]);

  // The broker's saved statements, which the book runs on for the accounts they cover.
  const [stmtRows, setStmtRows] = useState([]);
  const reloadStatements = useCallback(() => { db.loadStatements?.().then(setStmtRows).catch(() => setStmtRows([])); }, []);
  useEffect(() => { reloadStatements(); }, [reloadStatements]);

  /*
   * MT5 reports and OKX readings, read once here.
   *
   * The account index and the MT5 panel both need them, and two independent readers of one
   * list is how a screen ends up saying an account holds three reports while the panel
   * under it shows one.
   */
  const [mt5Reports, setMt5Reports] = useState(null);
  const [mt5Error, setMt5Error] = useState(null);
  useEffect(() => {
    let live = true;
    db.loadMt5Reports?.()
      .then((rows) => { if (live) setMt5Reports(rows.map(fromStoredMt5)); })
      .catch((e) => {
        if (!live) return;
        setMt5Reports([]);
        setMt5Error(e.code === "NO_TABLE"
          ? ["warn", "MT5 reports can't be kept yet: the table hasn't been added to the database (supabase/migrations/0015_mt5_reports.sql). What you open now is shown but not kept."]
          : ["bad", `Reports couldn't be loaded: ${e.message}`]);
      });
    return () => { live = false; };
  }, []);

  // Absent until the OKX work ships; the index reads zero rather than breaking.
  const [okxReadings, setOkxReadings] = useState(0);
  useEffect(() => {
    let live = true;
    db.loadOkxSnapshots?.().then((r) => { if (live) setOkxReadings((r || []).length); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const feeds = useMemo(() => (settings ? feedsFor(stmtRows, fills, settings.brokers) : {}), [stmtRows, fills, settings?.brokers]);
  const pf = useMemo(() => (settings ? portfolio(fills, settings, undefined, feeds) : null), [fills, settings, feeds]);

  /*
   * Writes today's equity, margin and lots for each account into settings, so
   * that tomorrow the chart can show what today actually looked like rather
   * than a rebuild of it.
   *
   * This deliberately runs on every recompute, not once a day: the figure that
   * matters is where the account ended up, so a later change today overwrites
   * this morning's row. mergeSnapshot hands back the same array when nothing
   * moved, which is what stops the write → recompute → write circle.
   */
  useEffect(() => {
    if (!pf || !settings) return;
    const rows = snapshotRows(pf);
    setSettings((s) => {
      const next = mergeSnapshot(s.history, rows);
      return next === s.history ? s : { ...s, history: next };
    });
  }, [pf, settings]);

  /*
   * Typing a current price flashes the risk warnings: once the trader pauses (0.7 s), every rule
   * is checked at the new price and, if anything isn't Normal, the banner flashes with all of it
   * for a few seconds — on whatever tab the price was typed.
   */
  const [flashAt, setFlashAt] = useState(0);
  const flashTimer = useRef(null);
  useEffect(() => {
    if (!flashAt) return;
    const t = setTimeout(() => setFlashAt(0), 6000);
    return () => clearTimeout(t);
  }, [flashAt]);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  if (loadErr) return <div className="auth"><div className="panel"><div className="ph"><h2 className="bad">Couldn't load your data</h2></div><div className="pb"><p>{loadErr}</p><p className="dim">Please reload the page.</p></div></div></div>;
  if (!settings || !pf) return <div className="auth dim">Loading your data…</div>;

  const L = settings.limits;
  /*
   * With more than one currency in play there is no "all brokers" to show, so the view
   * falls to a single account whatever was stored. Everything below — the top strip, every
   * table, every chart — then describes one account in one currency, and the figures on it
   * are true.
   */
  const mixed = mixedCurrency(settings.brokers);
  const stored = settings.brokers.some((b) => b.id === settings.view) ? settings.view : "all";
  const view = mixed && stored === "all" ? (settings.brokers[0]?.id ?? "all") : stored;
  const setView = (v) => setSettings((s) => ({ ...s, view: v }));
  const setBroker = (id, k, v) => setSettings((s) => ({ ...s, brokers: s.brokers.map((b) => (b.id === id ? { ...b, [k]: v } : b)) }));
  // A typed price carries when it was typed, so the next statement's settlement can replace it.
  const setMark = (key, k, v) => {
    setSettings((s) => ({ ...s, marks: { ...s.marks, [key]: { ...s.marks[key], [k]: v, ...(k === "price" ? { priceTs: new Date().toISOString() } : {}) } } }));
    if (k === "price" || k === "stop") { clearTimeout(flashTimer.current); flashTimer.current = setTimeout(() => setFlashAt(Date.now()), 700); }
  };
  const addFills = async (rows) => { const res = await db.addFills(rows); await reloadFills(); return res; };
  const setScen = (patch) => setSettings((s) => ({ ...s, scenario: { ...s.scenario, ...patch } }));
  /*
   * Hiding the figures across the top. Its own preference, deliberately separate from the
   * one on Closed and Analysis: wanting the season's tally out of sight is not the same
   * wish as wanting today's equity out of sight, and a trader may well want one and not
   * the other.
   */
  const hideTop = Boolean(settings.prefs?.hideFigures);
  const setHideTop = (v) => setSettings((s) => ({ ...s, prefs: { ...s.prefs, hideFigures: v } }));

  // scope for the top bar
  const scoped = view === "all" ? null : pf.acct(view);
  /*
   * The currency every figure below will be printed in. Written here, in Tracker's own
   * body, before a single child renders — see the note on DISPLAY. With one currency
   * across the desk the combined view keeps working and uses it; with several, `view` can
   * no longer be "all", so there is always exactly one account to take it from.
   */
  DISPLAY.cur = scoped?.currency || currenciesOf(settings.brokers)[0] || "USD";
  const focus = scoped || pf.weakest;           // account whose TNE/IM is shown
  const ratio = focus ? focus.ratio : Infinity;
  const st = statusOf(ratio, focus, pf.minR);
  const k = scoped
    ? { TNE: scoped.TNE, IM: scoped.IM, upnl: scoped.upnl, today: scoped.realizedToday + scoped.upnl, room: scoped.IM > 0 ? scoped.lossToCall : null, lev: scoped.TNE > 0 && scoped.notional ? scoped.notional / scoped.TNE : null }
    : { TNE: pf.total.TNE, IM: pf.total.IM, upnl: pf.total.upnl, today: pf.total.todayPnl, room: pf.total.lossToCall, lev: pf.total.TNE > 0 && pf.total.notional ? pf.total.notional / pf.total.TNE : null };
  const slotsLeft = Math.max(0, n(L.maxTrades) - pf.rows.length);
  const callR = focus?.callR ?? 1;
  const scaleMax = Math.max(pf.minR * 2, 3, isFinite(ratio) ? Math.min(ratio, pf.minR * 4) : 0);
  const pos = (r) => Math.min(100, Math.max(0, (r / scaleMax) * 100));
  const save = { saved: [isRemote ? "Saved" : "Saved locally", "var(--ok)"], saving: ["Saving…", "var(--warn)"], error: ["Save failed", "var(--bad)"] }[saveState];
  // The risk level of each account on the statements: the Risk tab's marker and the banner.
  // Not a hook: this runs after the loading returns above.
  const risks = pf.accounts.filter((a) => a.fromStatement).map((a) => ({ a, ...riskOf(pf, settings, fills, a) }));
  const worst = risks.reduce((w, r) => (!w || LEVEL_RANK[r.res.level.level] > LEVEL_RANK[w.res.level.level] ? r : w), null);
  const riskBadge = worst && worst.res.level.level !== "ok" ? { watch: "!", cut: "!!", flat: "!!!" }[worst.res.level.level] : null;
  const nav = [["dash", "Positions"], ["risk", "Risk", riskBadge], ["scen", "Scenarios"], ["fills", "Fills", fills.length], ["statements", "Statements"], ["closed", "Closed", pf.book.closed.length], ["analysis", "Analysis"], ["funds", "Funds"], ["settings", "Settings"]];

  return (
    <DirtyCtx.Provider value={dirtyApi}>
    <div className="app">
      <nav className="rail" aria-label="Main">
        <div className="logo" title="Nexus RAMP - Risk and Margin Platform">N</div>
        {nav.map(([key, l, c]) => (
          <button key={key} aria-current={tab === key ? "page" : undefined} onClick={() => goTab(key)}>
            {ICONS[key]}{l}{c ? <span className="badge">{c > 999 ? "999+" : c}</span> : null}
          </button>
        ))}
        <div className="spacer" />
      </nav>

      <header className="top">
        <div className="brand"><b>Nexus</b><span>RAMP · Risk and Margin Platform</span></div>
        <div className="scope">
          <label className="f" style={{ gap: 2 }}>Account
            <select className="in" value={view} onChange={(e) => setView(e.target.value)} aria-label="Account shown">
              {/* Offered only while every account is in the same currency. Adding rupees
                  to dollars gives a number that looks right and is meaningless. */}
              {!mixed && <option value="all">All brokers</option>}
              {settings.brokers.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}{mixed ? ` · ${b.currency || "USD"}` : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="kpis">
          <div className="kpi ratio" title="Total net equity ÷ initial margin, per broker account">
            <div className="rv">
              <label>TNE / IM{!scoped && focus ? ` · weakest: ${focus.name}` : ""}</label>
              <b className={st.cls === "dim" ? "" : st.cls}>{ratioTxt(ratio)}</b>
            </div>
            <div className="meter" aria-hidden="true">
              <div className="bar">
                <span style={{ width: `${pos(callR)}%`, background: "#E7A1A5", borderRadius: "3px 0 0 3px" }} />
                <span style={{ width: `${Math.max(0, pos(pf.minR) - pos(callR))}%`, background: "#EDCF93" }} />
                <span style={{ flex: 1, background: "#9FD4BD", borderRadius: "0 3px 3px 0" }} />
                {isFinite(ratio) && <div className="needle" style={{ left: `${pos(ratio)}%` }} />}
              </div>
              <div className="ticks">
                <i style={{ left: `${pos(callR)}%` }}>{Math.round(callR * 100)}%</i>
                <i style={{ left: `${pos(pf.minR)}%` }}>{L.minRatio}%</i>
              </div>
            </div>
            <span className={`pill ${st.cls}`}><span className={st.cls}>{st.t}</span></span>
          </div>
          {/*
            * The money across the top, hideable.
            *
            * The TNE/IM gauge and its verdict beside it are NOT part of this and never hide.
            * They are the one thing on this bar that says whether the account is in trouble,
            * they carry no figure anybody flinches at, and a risk platform that can be put
            * into a state where nothing warns you is not one worth selling.
            */}
          {!hideTop && <>
          <div className="kpi"><label>Total net equity</label><b>{money(k.TNE)}</b></div>
          <div className="kpi"><label>Initial margin</label><b>{money(k.IM)}</b></div>
          <div className="kpi"><label>Open P&L</label><b className={pc(k.upnl)}>{signed(k.upnl)}</b></div>
          <div className="kpi"><label>Today</label><b className={pc(k.today)}>{signed(k.today)}</b></div>
          <div className="kpi"><label>{scoped ? "Room to margin call" : "Least room to call"}</label><b className={k.room !== null && k.room <= 0 ? "bad" : ""}>{k.room !== null ? money(k.room) : "—"}</b></div>
          <div className="kpi hide-m"><label>Leverage used</label><b>{k.lev ? `${k.lev.toFixed(1)}×` : "—"}</b></div>
          <div className="kpi"><label>Slots left</label><b className={slotsLeft === 0 ? "bad" : slotsLeft <= 2 ? "warn" : ""}>{slotsLeft}<span className="faint" style={{ fontSize: 13 }}> / {L.maxTrades}</span></b></div>
          </>}
        </div>
        <div className="topright">
          <button className="btn ghost" aria-pressed={hideTop} onClick={() => setHideTop(!hideTop)}
            title={hideTop
              ? "Show the figures again: equity, margin and P&L across the top, and the summary rows on Closed and Analysis."
              : "Put the figures away everywhere — across the top, and the summary rows on Closed and Analysis. The TNE/IM gauge and its verdict stay: nothing that warns you is ever hidden."}>
            {hideTop ? "Show figures" : "Hide figures"}
          </button>
          <span title={save[0]}><span className="dot" style={{ background: save[1] }} /><span className="savetxt">{save[0]}</span></span>
          {auth.enabled && (
            <>
              <span className="who" title={user.email}>{user.email}</span>
              <button className="btn ghost" onClick={() => auth.signOut()}>Sign out</button>
            </>
          )}
        </div>
      </header>

      <main className="main">
        {isDemo
          ? <div className="banner demo-banner">Demo account — an invented trader, with generated Orient statements and TT fills. Nothing here is real, and nothing you change leaves this browser. <button className="linklike" onClick={resetDemo}>Start the demo again</button></div>
          : !isRemote && <div className="banner">No database connected — data is saved in this browser only.</div>}
        {worst && worst.res.level.level !== "ok" && (tab !== "risk" || flashAt > 0) && (
          <div key={flashAt || "steady"} className={`banner${flashAt ? ` flash flash-${worst.res.level.level}` : ""}`} role="alert" style={{ cursor: "pointer" }} onClick={() => goTab("risk")}>
            <b className={worst.res.level.level === "watch" ? "warn" : "bad"}>{{ watch: "🟠", cut: "🔴", flat: "⛔" }[worst.res.level.level]} {worst.a.name}: {worst.res.level.title}</b>
            {worst.res.budget && <span> · {worst.res.budget.ddPct.toFixed(1)}% below the peak{worst.res.budget.toFlat > 0 ? ` · ${money(worst.res.budget.toFlat)} more before go flat` : ""}</span>}
            {!flashAt && <span> · {worst.res.level.actions[0]}{worst.res.level.actions.length > 1 ? ` (+${worst.res.level.actions.length - 1} more)` : ""}</span>}
            {tab !== "risk" && <span> · <u>Risk tab</u></span>}
            {flashAt > 0 && risks.filter((r) => r.res.level.level !== "ok").map((r) => (
              <div key={r.a.id}>
                {risks.length > 1 && <div style={{ marginTop: 6, fontWeight: 600 }}>{r.a.name}</div>}
                <div className="riskcards">{byUrgency(r.res.rules).filter((x) => x.status !== "ok" && x.status !== "na").map((x) => <RiskCard key={x.id} rule={x} />)}</div>
              </div>
            ))}
          </div>
        )}
        {tab === "dash" && <Dashboard pf={pf} settings={settings} view={view} setView={setView} fills={fills} setMark={setMark} addFills={addFills} reloadFills={reloadFills} goFills={() => goTab("fills")} goSettings={() => goTab("settings")} goScen={() => goTab("scen")} />}
        {tab === "risk" && <GuardPanel pf={pf} settings={settings} setSettings={setSettings} view={view} fills={fills} />}
        {tab === "scen" && <ScenarioTab pf={pf} settings={settings} setSettings={setSettings} view={view} fills={fills} setScen={setScen} setMark={setMark} />}
        {tab === "fills" && <FillsTab settings={settings} setSettings={setSettings} view={view} fills={fills} addFills={addFills} reloadFills={reloadFills} setBroker={setBroker} />}
        {tab === "statements" && <>
          <AccountSourcesPanel settings={settings} setSettings={setSettings} stmtRows={stmtRows}
            mt5Reports={mt5Reports ?? []} okxReadings={okxReadings} fills={fills} goSettings={() => goTab("settings")} />
          <StatementsPanel fills={fills} onChanged={reloadStatements} />
          <Mt5Panel settings={settings} setSettings={setSettings} reloadFills={reloadFills}
            reports={mt5Reports} setReports={setMt5Reports} reportsError={mt5Error} />
        </>}
        {tab === "closed" && <ClosedTab pf={pf} settings={settings} setSettings={setSettings} view={view} fills={fills} />}
        {tab === "analysis" && <AnalysisTab pf={pf} settings={settings} setSettings={setSettings} view={view} fills={fills} stmtRows={stmtRows} />}
        {tab === "funds" && <FundsTab pf={pf} settings={settings} setSettings={setSettings} view={view} />}
        {tab === "settings" && <SettingsTab settings={settings} setSettings={setSettings} pf={pf} fills={fills} reloadFills={reloadFills} stmtRows={stmtRows} reloadStatements={reloadStatements} />}
      </main>
    </div>
    </DirtyCtx.Provider>
  );
}

// ---------- dashboard ----------
// ---------- trader's book: open + closed per product ----------
function bookRows(pf, view) {
  const by = {};
  const get = (broker, product) => (by[`${broker}|${product}`] ||= { key: `${broker}|${product}`, broker, product, open: null, trades: 0, lots: 0, buyQ: 0, buyV: 0, sellQ: 0, sellV: 0, pnl: 0, fees: 0 });
  pf.rows.forEach((r) => { if (view === "all" || r.broker === view) get(r.broker, r.product).open = r; });
  pf.book.closed.forEach((c) => {
    if (view !== "all" && c.broker !== view) return;
    const g = get(c.broker, c.product);
    const q = +c.qty;
    const entryV = c.avgEntry * q, exitV = c.avgExit * q;
    if (c.side === "Long") { g.buyQ += q; g.buyV += entryV; g.sellQ += q; g.sellV += exitV; }
    else { g.sellQ += q; g.sellV += entryV; g.buyQ += q; g.buyV += exitV; }
    g.trades++; g.lots += q; g.pnl += c.pnl; g.fees += c.fees || 0;
  });
  return Object.values(by).sort((a, b) => (!!b.open - !!a.open) || a.product.localeCompare(b.product));
}

function Book({ pf, settings, view, addFills, reloadFills }) {
  const ask = useConfirm();
  const [openKey, setOpenKey] = useState(null);
  const [sel, setSel] = useState(() => new Set());
  const [basis, setBasis] = useState("entry");
  const [statedPx, setStatedPx] = useState("");
  const [busy, setBusy] = useState(false);
  const rows = bookRows(pf, view);
  const bname = (id) => settings.brokers.find((b) => b.id === id)?.name || id;
  const open = rows.filter((r) => r.open);
  const longLots = sum(open.filter((r) => r.open.side === "Long"), (r) => r.open.lots);
  const shortLots = sum(open.filter((r) => r.open.side === "Short"), (r) => r.open.lots);
  const trades = sum(rows, (r) => r.trades), realized = sum(rows, (r) => r.pnl), upnl = sum(open, (r) => r.open.upnl);
  const all = view === "all";
  const avg = (v, q) => (q ? px(v / q) : "—");

  /*
   * Flattening. The plan is built from the same rows the table is drawing, so the money on the
   * confirm screen is the money the book will show afterwards — there is no second calculation
   * that could disagree with the first.
   */
  const canFlatten = typeof addFills === "function" && open.length > 0;
  const chosen = open.filter((r) => sel.has(r.key)).map((r) => r.open);
  const plan = chosen.length ? flattenPlan(chosen, { at: basis, price: statedPx }) : [];
  const planReady = plan.length === chosen.length && chosen.length > 0;
  const bookedPnl = planPnl(plan);
  const toggle = (k) => setSel((cur) => { const next = new Set(cur); next.has(k) ? next.delete(k) : next.add(k); return next; });
  const priceLine = (p) => `${p.product} · ${p.side === "Long" ? "sell" : "buy"} ${qty(p.lots)} at ${px(p.exit)} · ${signed(p.pnl)}`;

  const doFlatten = async () => {
    if (!planReady || busy) return;
    const r = await ask({
      title: `Flatten ${plan.length} position${plan.length === 1 ? "" : "s"}?`,
      body: `This writes ${planFills(plan).length} offsetting fill${planFills(plan).length === 1 ? "" : "s"}, dated now, and books ${signed(bookedPnl)} of realized P&L.`,
      detail: plan.map(priceLine).join("\n"),
      confirmLabel: "Write the fills",
    });
    if (!r?.ok) return;
    setBusy(true);
    try {
      await addFills(planFills(plan));
      await reloadFills?.();
      setSel(new Set());
      setStatedPx("");
    } finally { setBusy(false); }
  };

  return (
    <section className="panel o3 book">
      {/*
        * The last tally "Hide figures" had not reached. The whole row goes, not just the two
        * money tiles, exactly as the header and the Closed and Analysis rows do — a switch
        * that puts some of the numbers away and leaves others is worse than one that does
        * nothing, because you stop knowing what it did.
        *
        * The table below stays: it is the book, not a tally of it, and hiding it would leave
        * the page empty.
        */}
      {!Boolean(settings.prefs?.hideFigures) && (
        <div className="booktiles">
          <div className="tile"><label>Open positions</label><b>{open.length}</b><small>{open.length ? `${qty(longLots)} lots long · ${qty(shortLots)} lots short` : "You're flat"}</small></div>
          <div className="tile"><label>Open P&amp;L</label><b className={pc(upnl)}>{signed(upnl)}</b><small>At the current prices you've entered</small></div>
          <div className="tile"><label>Closed trades</label><b>{trades}</b><small>{qty(sum(rows, (r) => r.lots))} lots squared off</small></div>
          <div className="tile"><label>Realized P&amp;L</label><b className={pc(realized)}>{signed(realized)}</b><small>After fees</small></div>
        </div>
      )}
      <div className="ph"><h2>Book by product<span className="dim">Open position and closed trades, side by side. Click an open position to see its lots.</span></h2></div>
      {canFlatten && (
        <div className="flatbar">
          {chosen.length === 0 ? (
            <span className="faint">Tick a position to flatten it — for a contract you rolled, or a spread you legged out of somewhere else.</span>
          ) : (
            <>
              <span><b>{chosen.length}</b> selected</span>
              <label className="radio"><input type="radio" name="flatbasis" checked={basis === "entry"} onChange={() => setBasis("entry")} /> <span>At its own entry price <span className="faint">— books nothing</span></span></label>
              <label className="radio"><input type="radio" name="flatbasis" checked={basis === "mark"} onChange={() => setBasis("mark")} /> <span>At the current price <span className="faint">— books today&rsquo;s open P&amp;L</span></span></label>
              <label className="radio"><input type="radio" name="flatbasis" checked={basis === "price"} onChange={() => setBasis("price")} /> <span>At</span></label>
              <input className="pxin" type="text" inputMode="decimal" placeholder="price" value={statedPx}
                onChange={(e) => { setStatedPx(e.target.value); setBasis("price"); }} aria-label="Flatten at this price" />
              <span className={planReady ? (bookedPnl === 0 ? "dim" : pc(bookedPnl)) : "faint"}>
                {planReady ? <>Books <b>{signed(bookedPnl)}</b></> : "Enter a price"}
              </span>
              <button className="btn" disabled={!planReady || busy} onClick={doFlatten}>{busy ? "Writing…" : "Flatten"}</button>
              <button className="btn ghost" onClick={() => setSel(new Set())}>Clear</button>
            </>
          )}
        </div>
      )}
      {rows.length === 0 ? <div className="empty">Nothing traded yet. Upload a fills file to get started.</div> : (
        <div className="tw">
          <table className="booktable">
            <thead>
              <tr className="grp"><th colSpan={(all ? 2 : 1) + (canFlatten ? 1 : 0)}></th><th colSpan={4} className="gOpen">Open now</th><th colSpan={5} className="gClosed">Closed trades</th></tr>
              <tr>
                {canFlatten && <th className="tick" title="Flatten"><span className="sr">Flatten</span></th>}
                {all && <th className="txt">Broker</th>}<th className="txt">Product</th>
                <th className="gOpen">Position</th><th className="gOpen">Avg price</th><th className="gOpen">Current</th><th className="gOpen">Open P&amp;L</th>
                <th className="gClosed">Avg buy</th><th className="gClosed">Avg sell</th><th className="gClosed">Realized</th><th className="gClosed">Trades</th><th className="gClosed">Lots</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const o = r.open, isOpen = openKey === r.key;
                return [
                  <tr key={r.key} className={o ? "clickable" : ""} onClick={() => o && setOpenKey(isOpen ? null : r.key)} aria-expanded={o ? isOpen : undefined}>
                    {canFlatten && (
                      <td className="tick" onClick={(e) => e.stopPropagation()}>
                        {o ? <input type="checkbox" checked={sel.has(r.key)} onChange={() => toggle(r.key)} aria-label={`Flatten ${r.product}`} /> : null}
                      </td>
                    )}
                    {all && <td className="txt dim">{bname(r.broker)}</td>}
                    <td className="txt"><b>{r.product}</b>{o && <span className="faint" style={{ marginLeft: 6 }}>{isOpen ? "▾" : "▸"}</span>}</td>
                    <td>{o ? <><Side s={o.side} /> <b>{qty(o.lots)}</b></> : <span className="faint">Flat</span>}</td>
                    <td>{o ? <b>{px(o.avg)}</b> : <span className="faint">—</span>}</td>
                    <td className="dim">{o ? px(o.mark) : "—"}</td>
                    <td className={o ? pc(o.upnl) : "faint"}>{o ? signed(o.upnl) : "—"}</td>
                    <td>{avg(r.buyV, r.buyQ)}</td>
                    <td>{avg(r.sellV, r.sellQ)}</td>
                    <td className={r.trades ? pc(r.pnl) : "faint"}>{r.trades ? <b>{signed(r.pnl)}</b> : "—"}</td>
                    <td className="dim">{r.trades || "—"}</td>
                    <td className="dim">{r.lots ? qty(r.lots) : "—"}</td>
                  </tr>,
                  isOpen && o && (
                    <tr key={r.key + "-lots"} className="lotsrow">
                      <td colSpan={(all ? 11 : 10) + (canFlatten ? 1 : 0)}>
                        <div className="lots">
                          <div className="faint" style={{ marginBottom: 4 }}>Open lots, oldest first{settings.brokers.find((b) => b.id === r.broker)?.method === "leverage" ? "" : " (these close first under FIFO)"}</div>
                          <table>
                            <thead><tr><th className="txt">Opened</th><th>Side</th><th>Lots</th><th>Price</th><th>Open P&amp;L</th><th className="txt">Ticket</th></tr></thead>
                            <tbody>
                              {(o.lotsOpen || []).map((l, i) => (
                                <tr key={i}>
                                  <td className="txt dim">{dt(l.ts)}</td><td><Side s={l.q > 0 ? "Long" : "Short"} /></td><td>{qty(Math.abs(l.q))}</td><td>{px(l.price)}</td>
                                  <td className={pc(Math.sign(l.q) * (o.mark - l.price))}>{signed(Math.sign(l.q) * (o.mark - l.price) * o.size * Math.abs(l.q))}</td>
                                  <td className="txt faint">{l.id || "—"}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </td>
                    </tr>
                  ),
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/*
 * Every account, one table, for a range the trader picks.
 *
 * The desk runs across three brokers and until now the only way to answer "how did the
 * month go" was to add three screens up by hand. This is that sum.
 *
 * What it will NOT do is add currencies together. Where the accounts disagree the total is
 * withheld and says why, rather than printing a figure that looks authoritative and means
 * nothing — somebody could size a position on it.
 */
function CumulativePanel({ pf, settings, charges, goSettings }) {
  const hidden = Boolean(settings?.prefs?.hideFigures);
  const months = useMemo(() => monthsIn(pf.book.realized), [pf.book.realized]);
  /*
   * Opens on the latest month that has trading in it, not on "today".
   *
   * A desk looking at this on the 1st wants December, not an empty January — and an empty
   * table on first sight reads as a product that does not work rather than as a month that
   * has not started.
   */
  const [range, setRange] = useState(() => (months[0] ? { from: months[0].from, to: months[0].to } : { from: "", to: "" }));

  const accounts = useMemo(() => pf.accounts.map((a) => ({
    id: a.id, name: a.name || a.id, capital: a.capital, currency: a.currency || "USD",
  })), [pf.accounts]);
  const openPnl = useMemo(() => Object.fromEntries(pf.accounts.map((a) => [a.id, a.upnl])), [pf.accounts]);

  const { rows, total } = useMemo(
    () => summaryRows({ accounts, realized: pf.book.realized, charges, openPnl, from: range.from || null, to: range.to || null }),
    [accounts, pf.book.realized, charges, openPnl, range],
  );

  const cents = (v) => (v === null || v === undefined || !isFinite(v) ? "—" : (v < 0 ? "-" : "") + "$" + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const show = (v) => (hidden ? "•••" : cents(v));
  const pct = (v) => (v === null || v === undefined ? "—" : `${v.toFixed(2)}%`);
  const pc = (v) => (v > 0 ? "ok" : v < 0 ? "bad" : "");
  const label = months.find((m) => m.from === range.from && m.to === range.to)?.label;

  return (
    <section className="panel">
      <div className="ph">
        <h2>All brokers<span className="dim">{label ? label : "the range below"}</span></h2>
        <div className="actions">
          {months.slice(0, 3).map((m) => (
            <button key={m.key} className={`btn ghost${range.from === m.from && range.to === m.to ? " on" : ""}`}
              onClick={() => setRange({ from: m.from, to: m.to })}>{m.label}</button>
          ))}
          <input className="cell" type="date" value={range.from} aria-label="From"
            onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} />
          <input className="cell" type="date" value={range.to} aria-label="To"
            onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} />
        </div>
      </div>

      <div className="tw">
        <table>
          <thead><tr>
            <th className="txt">Sr</th><th className="txt">Broker</th><th>Capital deployed</th>
            <th>P&amp;L</th><th>Fees</th><th>Net P&amp;L</th><th>Open P&amp;L</th><th>Return on capital</th>
          </tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.id}>
                <td className="txt faint">{i + 1}</td>
                <td className="txt">{r.name}{r.currency !== "USD" && <span className="faint"> · {r.currency}</span>}</td>
                <td>{r.capital > 0 ? show(r.capital) : <button className="linklike" onClick={goSettings}>set it</button>}</td>
                <td className={pc(r.gross)}>{show(r.gross)}</td>
                <td className={r.fees ? "bad" : "faint"}>{r.fees ? show(r.fees) : "—"}</td>
                <td className={pc(r.net)}><b>{show(r.net)}</b></td>
                <td className={pc(r.open)}>{hidden ? "•••" : r.open ? cents(r.open) : <span className="faint">—</span>}</td>
                <td className={pc(r.returnPct)}>{hidden ? "•••" : r.returnPct === null ? <span className="faint">no capital set</span> : <b>{pct(r.returnPct)}</b>}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            {total.mixed ? (
              <tr><td colSpan={8} className="txt warn">
                These accounts are held in {total.currencies.join(" and ")}, so there is no honest total:
                adding them would produce a figure that means nothing. Each row above stands on its own.
              </td></tr>
            ) : (
              <tr>
                <td className="txt"></td><td className="txt"><b>Total</b></td>
                <td><b>{show(total.capital)}</b></td>
                <td className={pc(total.gross)}>{show(total.gross)}</td>
                <td className={total.fees ? "bad" : "faint"}>{total.fees ? show(total.fees) : "—"}</td>
                <td className={pc(total.net)}><b>{show(total.net)}</b></td>
                <td className={pc(total.open)}>{hidden ? "•••" : total.open ? cents(total.open) : <span className="faint">—</span>}</td>
                <td className={pc(total.returnPct)}>{hidden ? "•••" : total.returnPct === null ? <span className="faint">—</span> : <b>{pct(total.returnPct)}</b>}</td>
              </tr>
            )}
          </tfoot>
        </table>
      </div>

      <div className="pb" style={{ paddingTop: 9 }}>
        <p className="faint" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.6 }}>
          <b>P&amp;L is realised</b> — trades squared off inside the dates, which is what ties to a
          statement. Open P&amp;L is where the held positions stand <i>now</i> and is not in the return,
          because a month's return should not keep moving after the month has ended.
          {" "}Fees are the commission and exchange charges carried on the fills. Standing charges from
          the statements — platform, market data — are <b>not</b> in this column yet; they are itemised
          on the Analysis tab, and folding them in means matching a statement account to a broker here,
          which is worth getting right rather than quickly.
          {" "}Capital deployed is what each account is set to in <button className="linklike" onClick={goSettings}>Settings</button>.
        </p>
      </div>
    </section>
  );
}

function Dashboard({ pf, settings, view, setView, fills, setMark, addFills, reloadFills, goFills, goSettings, goScen }) {
  const L = settings.limits;
  const all = view === "all";
  const rows = all ? pf.rows : pf.rows.filter((r) => r.broker === view);
  const accts = all ? pf.accounts : pf.accounts.filter((a) => a.id === view);
  const scen = settings.brokers.filter((b) => all || b.id === view).map((b) => ({ b, ...scenarioFor(pf, settings, b) }));
  const tName = { min: `your ${L.minRatio}% minimum`, call: "the margin call level", stop: "the stop-out level" }[settings.scenario.target];
  const summaryCharges = useMemo(() => [], []);


  /*
   * Expiry. Worked out once, here, so the column, the warning and the tooltip are the same
   * reading — a row that says "in 3 days" and a warning that says 4 would be worse than neither.
   * ROLL_WINDOW is how far ahead a roll stops being a note and becomes a decision.
   */
  const ROLL_WINDOW = 7;
  rows.forEach((r) => {
    r.contract = contractFor(r.spec, r.product, expiriesOf(pf.acct(r.broker)?.fromStatement));
    r.expiry = r.contract && expiryState(r.contract.near, new Date(), ROLL_WINDOW);
  });
  const anyExpiry = rows.some((r) => r.expiry);

  const warnings = [];
  /*
   * Said before the margin warnings, because an expiry is a deadline rather than a level: it
   * does not improve if the market comes back. A contract already past its last trading day is
   * red — the position cannot still be live at the broker, so the book and the account disagree.
   */
  for (const { row: r, contract, state } of expiringRows(rows, new Date(), ROLL_WINDOW)) {
    const who = all ? `${r.brokerName}: ` : "";
    const size = `${r.side.toLowerCase()} ${qty(r.lots)}`;
    // On a spread it is the nearer leg that ends it, so that is the date quoted.
    const when = `${formatExpiry(contract.near)}${contract.far ? ", the nearer leg" : ""}`;
    warnings.push(state.expired
      ? ["bad", `${who}${r.product} stopped trading ${state.label} (${when}) and you are still showing ${size}. Roll it, or square it off on the Book panel.`]
      : ["warn", `${who}${r.product} stops trading ${state.label} (${when}) — ${size} to roll or exit.`]);
  }
  for (const a of accts) {
    if (!isFinite(a.ratio)) continue;
    const nm = all ? `${a.name}: ` : "";
    if (a.ratio <= a.stopR) warnings.push(["bad", `${nm}TNE/IM ${ratioTxt(a.ratio)} is at or below the ${a.stopRatio}% stop-out level.`]);
    else if (a.ratio <= a.callR) warnings.push(["bad", `${nm}TNE/IM ${ratioTxt(a.ratio)} is at or below the ${a.callRatio}% margin call level.`]);
    else if (a.ratio < pf.minR) warnings.push(["warn", `${nm}TNE/IM ${ratioTxt(a.ratio)} is under your ${L.minRatio}% minimum. Don't add positions.`]);
    else if (a.ratio < pf.minR * 1.2) warnings.push(["warn", `${nm}TNE/IM ${ratioTxt(a.ratio)} is close to your ${L.minRatio}% minimum.`]);
  }
  /*
   * Against the combined limit where there is one, and against this account's own where
   * there is not — never against a limit denominated in a currency the loss is not in.
   */
  /*
   * Said once, plainly, because a missing option is otherwise a mystery: the combined
   * view is gone because it would have to add two currencies together.
   */
  if (mixedCurrency(settings.brokers)) {
    warnings.push(["dim", `Your accounts are in ${currenciesOf(settings.brokers).join(" and ")}. RAMP does not convert between currencies, so there is no combined view — each account is shown on its own, in its own money.`]);
  }

  const capNow = pf.dailyCap ?? focus?.dailyCap ?? null;
  const lossNow = pf.dailyCap !== null ? pf.total.todayPnl : (focus ? focus.realizedToday + focus.upnl : null);
  const capScope = pf.dailyCap !== null ? " across all brokers" : ` on ${focus?.name ?? "this account"}`;
  if (capNow > 0 && lossNow !== null && lossNow <= -capNow) warnings.push(["bad", `Daily loss limit hit (${money(lossNow)}${capScope}). Stop trading today.`]);
  else if (capNow > 0 && lossNow !== null && lossNow <= -0.7 * capNow) warnings.push(["warn", `Today's loss is ${pct(-lossNow / capNow)} of your daily limit.`]);
  if (pf.rows.length >= n(L.maxTrades)) warnings.push(["bad", `Maximum of ${L.maxTrades} open positions reached.`]);
  // Say it on the dashboard too: a scenario that quietly leaves something out
  // is worse than one that admits it.
  const optsOn = [...new Set(scen.flatMap((x) => x.optionsOn.map((o) => o.product)))];
  if (optsOn.length) warnings.push(["warn", `${optsOn.join(", ")}: an option isn't stressed by the scenario yet, so its risk isn't in these figures. P&L and positions are unaffected.`]);
  accts.forEach((a) => { if (!n(a.capital) && a.rows.length) warnings.unshift(["warn", `${a.name}: no funds recorded. Add its deposits in Funds, or TNE/IM and the scenario are wrong.`]); });
  rows.forEach((r) => {
    const nm = all ? `${r.brokerName} ${r.product}` : r.product;
    /*
     * First in the list and marked bad, because every other figure on the screen is
     * downstream of it — and unlike a missing stop, this one is silently WRONG rather
     * than merely incomplete.
     */
    if (r.signFlip) warnings.push(["bad", `${nm}: current price ${px(r.mark)} is ${r.mark > 0 ? "positive" : "negative"} but the position was opened at ${px(r.avg)}. Check the sign — this is putting ${signed(r.upnl)} into your open P&L, your equity and your TNE/IM.`]);
    if (r.noMargin) warnings.push(["warn", `${nm}: broker margin per lot not set (Settings). TNE/IM is understated.`]);
    if (!r.hasStop) warnings.push(["warn", `${nm}: no stop — risk is unlimited.`]);
    else if (r.risk > (pf.acct(r.broker)?.riskCap ?? Infinity)) warnings.push(["bad", `${nm}: risk ${money(r.risk)} exceeds per-trade limit ${money(pf.acct(r.broker).riskCap)}.`]);
  });
  scen.forEach(({ b, res, acc, callMove }) => {
    if (!isFinite(res.ratio)) return;
    const nm = all ? `${b.name}: ` : "";
    if (res.ratio <= acc.stopR) warnings.unshift(["bad", `${nm}your scenario takes this account to stop-out (${ratioTxt(res.ratio)}).`]);
    else if (res.ratio <= acc.callR) warnings.unshift(["bad", `${nm}your scenario triggers a margin call (${ratioTxt(res.ratio)}).`]);
    if (callMove !== null && isFinite(callMove) && callMove < 5) warnings.unshift(["bad", `${nm}a ${callMove.toFixed(1)}% move against your positions triggers a margin call.`]);
  });
  const bad = warnings.some((w) => w[0] === "bad");

  // stress: same adverse move on every position in scope; report the worst account afterwards
  const recent = pf.book.closed.filter((c) => all || c.broker === view).slice(0, 6);
  const bname = (id) => settings.brokers.find((b) => b.id === id)?.name || id;
  // Summed from the products that made the day, so the day and the rows under it can never
  // disagree about size.
  const lotsOn = (d) => (parts.get(d) || []).reduce((a, g) => a + g.lots, 0);

  return (
    <div className="grid-dash">
      <div className="col">
      {/*
        * The whole desk first, then this account.
        *
        * Every other panel here answers "what am I holding"; this one answers "how did the
        * month go", which is the question that gets asked out loud. It stays above the rest
        * and it ignores the account filter deliberately — its whole purpose is the sum
        * across brokers, and filtering it to one would make it a worse version of the panels
        * underneath.
        */}
      {all && <CumulativePanel pf={pf} settings={settings} charges={summaryCharges} goSettings={goSettings} />}
      {/*
        * Ordered the way the morning is read: what am I holding, what did I just close,
        * then the book behind both. Book by product is the reference view — every product
        * ever traded, open and closed side by side — so it sits under the two that answer
        * "right now", rather than above them.
        */}
        <section className="panel o1">
          <div className="ph">
            <h2>Open positions<span className="dim">{rows.length}{!all && ` · ${bname(view)}`}</span></h2>
            <div className="actions"><span className="faint hide-m" style={{ fontSize: 11 }}>Edit current price and stop in the table</span></div>
          </div>
          {rows.length === 0 ? (
            <div className="empty">No open positions{all ? "" : ` at ${bname(view)}`}. <button className="btn ghost" onClick={goFills}>Upload fills</button> to bring in your trades.</div>
          ) : (
            <div className="tw">
              <table>
                <thead><tr>{all && <th className="txt">Broker</th>}<th className="txt">Product</th><th>Side</th><th>Lots</th><th>Avg price</th><th>Current</th><th>Stop</th><th>Open P&L</th><th>Init. margin</th><th>Risk to stop</th><th>Opened</th>{anyExpiry && <th>Expires</th>}</tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.key}>
                      {all && <td className="txt dim">{r.brokerName}</td>}
                      <td className="txt"><b>{r.product}</b></td>
                      <td><Side s={r.side} /></td>
                      <td>{qty(r.lots)}</td>
                      <td><b>{px(r.avg)}</b></td>
                      {/* Flagged at the input as well as in Warnings: this is the box the
                          correction gets typed into, so it is where the red belongs. */}
                      {/* At settlement from the broker's latest statement unless a price was typed since;
                          typing one overrides it until the next statement. */}
                      <td><input className={`cell ${r.signFlip ? "need" : ""}`} type="number" step="0.01"
                        placeholder={r.markSource === "settle" ? px(r.mark) : px(r.avg)} value={r.markSource === "typed" ? settings.marks[r.key]?.price ?? "" : ""}
                        title={r.signFlip ? `Opened at ${px(r.avg)} — check the sign` : r.markSource === "settle" ? "Settlement from the broker's latest statement. Type a price to override it until the next statement." : undefined}
                        onChange={(e) => setMark(r.key, "price", e.target.value)}
                        aria-label={`Current price ${r.product} ${r.brokerName}`} />
                        {r.markSource === "settle" && <div className="faint" style={{ fontSize: 10 }}>settle {pf.acct(r.broker)?.fromStatement ? new Date(`${pf.acct(r.broker).fromStatement.date}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : ""}</div>}</td>
                      <td><input className={`cell ${r.hasStop ? "" : "need"}`} type="number" step="0.01" placeholder="Set" value={settings.marks[r.key]?.stop ?? ""} onChange={(e) => setMark(r.key, "stop", e.target.value)} aria-label={`Stop ${r.product} ${r.brokerName}`} /></td>
                      <td className={pc(r.upnl)}><b>{signed(r.upnl)}</b></td>
                      <td className={r.noMargin ? "warn" : ""} title={r.imLearned ? `${qty(r.lots)} × ${money(r.im / r.lots)} — what one of these has cost in initial margin, learned from the broker's statements` : r.method === "leverage" ? `${qty(r.lots)} × ${r.size} × ${px(r.avg)} ÷ ${r.lev}` : `${qty(r.lots)} × ${money(n(r.spec.margin))}`}>{r.noMargin ? "Not set" : money(r.im)}</td>
                      <td className={!r.hasStop || r.risk > (pf.acct(r.broker)?.riskCap ?? Infinity) ? "bad" : ""}>{r.hasStop ? money(r.risk) : "—"}</td>
                      <td className="dim">{dt(r.openTs)}</td>
                      {anyExpiry && (
                        <td className={r.expiry ? r.expiry.level : "faint"}
                          title={r.contract
                            ? (r.contract.far
                                ? `Legs stop trading ${formatExpiry(r.contract.near)} and ${formatExpiry(r.contract.far)} — the earlier one is the deadline`
                                : `Last trading day ${formatExpiry(r.contract.near)}`) + (r.contract.source === "orient" ? " · from Orient's statement" : " · typed in Settings")
                            : "No last trading day recorded — upload the daily statements, or set it on the broker's product list"}>
                          {r.expiry
                            ? <>
                                {formatExpiry(r.contract.near)}
                                <span className="lands">
                                  {r.expiry.expired ? `expired ${r.expiry.label}` : r.expiry.label}
                                  {r.contract.far && r.contract.far !== r.contract.near && <> · then {formatExpiry(r.contract.far)}</>}
                                </span>
                              </>
                            : "—"}
                        </td>
                      )}
                    </tr>
                  ))}
                  <tr className="total">
                    <td className="txt" colSpan={all ? 2 : 1}>Total</td><td colSpan={5}></td>
                    <td className={pc(sum(rows, (r) => r.upnl))}>{signed(sum(rows, (r) => r.upnl))}</td><td>{money(sum(rows, (r) => r.im))}</td><td>{money(sum(rows, (r) => r.risk || 0))}</td><td></td>{anyExpiry && <td></td>}
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel o2">
          <div className="ph"><h2>Recently closed</h2><span className="dim">Realized today <b className={`num ${pc(sum(accts, (a) => a.realizedToday))}`}>{signed(sum(accts, (a) => a.realizedToday))}</b></span></div>
          {recent.length === 0 ? <div className="empty">Closed trades appear here once they're squared off.</div> : (
            <div className="tw">
              <table>
                <thead><tr>{all && <th className="txt">Broker</th>}<th className="txt">Product</th><th>Side</th><th>Lots</th><th>Entry</th><th>Exit</th><th>Closed</th><th>Realized</th></tr></thead>
                <tbody>
                  {recent.map((c, i) => (
                    <tr key={i}>{all && <td className="txt dim">{bname(c.broker)}</td>}<td className="txt">{c.product}</td><td><Side s={c.side} /></td><td>{qty(c.qty)}</td><td>{px(c.avgEntry)}</td><td>{px(c.avgExit)}</td><td className="dim">{dt(c.closeTs)}</td><td className={pc(c.pnl)}><b>{signed(c.pnl)}</b></td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        <Book pf={pf} settings={settings} view={view} addFills={addFills} reloadFills={reloadFills} />
        {all && (
          <section className="panel o5">
            <div className="ph"><h2>Broker accounts<span className="dim">{pf.accounts.length}</span></h2><button className="btn ghost" onClick={goSettings}>Manage</button></div>
            <div className="tw">
              <table>
                <thead><tr><th className="txt">Broker</th><th className="txt">Margin basis</th><th>Capital</th><th>TNE</th><th>Initial margin</th><th>TNE / IM</th><th>Room to call</th><th>Open P&L</th><th>Positions</th></tr></thead>
                <tbody>
                  {pf.accounts.map((a) => {
                    const s = statusOf(a.ratio, a, pf.minR);
                    return (
                      <tr key={a.id} className="clickable" onClick={() => setView(a.id)} title={`Show ${a.name} only`}>
                        <td className="txt"><b>{a.name}</b>{a.fromStatement && <div className="faint" style={{ fontSize: 11 }}>From Orient's statement of {new Date(`${a.fromStatement.date}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" })} · {signed(a.fromStatement.sinceClose)} since</div>}</td>
                        <td className="txt dim">{a.fromStatement ? "Broker's statements" : basis(a)}</td>
                        <td>{money(n(a.capital))}</td><td>{money(a.TNE)}</td><td>{money(a.IM)}</td>
                        <td><b className={s.cls === "dim" ? "faint" : s.cls}>{ratioTxt(a.ratio)}</b>{isFinite(a.ratio) && <span className={`pill ${s.cls}`} style={{ marginLeft: 6 }}><span className={s.cls}>{s.t}</span></span>}</td>
                        <td className={a.IM > 0 && a.lossToCall <= 0 ? "bad" : ""}>{a.IM > 0 ? money(a.lossToCall) : "—"}</td>
                        <td className={pc(a.upnl)}>{signed(a.upnl)}</td><td>{a.rows.length}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

      </div>

      <div className="col">
        <section className="panel o0" style={{ borderColor: warnings.length ? (bad ? "#E7A1A5" : "#E8CD99") : undefined, borderTop: warnings.length ? `3px solid var(--${bad ? "bad" : "warn"})` : undefined }}>
          <div className="ph"><h2>Warnings<span className="dim">{warnings.length || ""}</span></h2>{warnings.length === 0 && <span className="ok" style={{ fontSize: 12 }}>All clear</span>}</div>
          {warnings.length > 0 && <ul className="warns">{warnings.map(([lvl, m], i) => <li key={i}><span className="dot" style={{ background: `var(--${lvl})` }} />{m}</li>)}</ul>}
        </section>


        <section className="panel o4">
          <div className="ph"><h2>Scenario check</h2><button className="btn ghost" onClick={goScen}>Open analysis</button></div>
          <div className="pb" style={{ display: "grid", gap: 10 }}>
            {scen.map(({ b, res, st, callMove }) => (
              <div key={b.id} className="preview" style={{ marginTop: 0 }}>
                <span><b style={{ color: "var(--text)" }}>{b.name}</b></span><span className={st.cls}>{isFinite(res.ratio) ? `${ratioTxt(res.ratio)} · ${st.t}` : "Flat"}</span>
                <span>Scenario loss</span><span className={res.loss ? "bad" : "faint"}>{money(-res.loss)}</span>
                <span>Margin call if</span><span className={callMove !== null && isFinite(callMove) && callMove < 10 ? "bad" : ""}>{moveTxt(callMove)}</span>
              </div>
            ))}
            <div className="faint" style={{ fontSize: 11 }}>Moves are set per product in Scenarios. Capacity keeps you above {tName}.</div>
          </div>
        </section>
      </div>
    </div>
  );
}


// ---------- Risk guardrails (accounts on the broker's statements) ----------
const RISK_FIELDS = [
 ["posLossPct", "One position's open loss, % of bankroll"], ["bookLossPct", "Book's open loss, % of bankroll"],
  ["dayLossPct", "Day's loss, % of bankroll"], ["ddWarnPct", "Drawdown: caution, %"], ["ddHalfPct", "Drawdown: half size, %"], ["ddFlatPct", "Drawdown: go flat, %"],
  ["addLossPct", "Adding to a loser: counts when it's down over, % of bankroll"], ["expiryDays", "Out before expiry, trading days"],
];
const STATUS_PILL = { ok: ["pill ok", "OK"], watch: ["pill warn", "Watch"], cut: ["pill bad", "CUT"], flat: ["pill bad", "GO FLAT"], na: ["pill dim", "—"] };
const LEVEL_CLASS = { ok: "ok", watch: "warn", cut: "bad", flat: "bad" };
const RULE_NAMES = { ddwarn: "Drawdown: caution", margin: "TNE / IM under 200%", adds: "Added to a losing position", bookloss: "Book's open loss", day: "Day's loss", dd: "Drawdown: half size", ddflat: "Drawdown: go flat", call: "Margin call" };

// Open lots as lines: "+3 CL–BZ Nov26", "−6 Oct26 HO–CL Crack", then outrights.
function openPositionsText(lots) {
  const { spreads, outrights } = spreadsFromLots((lots || []).filter((l) => !l.kind || l.kind === "F"));
  const sgn = (x) => (x > 0 ? `+${x}` : `−${Math.abs(x)}`);
  // The same spread paired two ways (by order id, by rule) is still one position: add them up.
  const net = new Map();
  for (const x of [...spreads.map((y) => ({ ...y, label: shortName(y.label) })), ...outrights]) if (x.lots) net.set(x.label, (net.get(x.label) || 0) + x.lots);
  return [...net].filter(([, q]) => q).map(([label, q]) => `${sgn(q)} ${label}`);
}

// Adds to a losing position, one line per trade: "Bought CL–BZ Oct26 at -7.69 · Average -7.0498".
function addsText(list) {
  const px = (x) => +(+x).toFixed(4);
  return (list || []).map((x) => `${x.side === "Buy" ? "Bought" : "Sold"} ${shortName(x.product)} at ${px(x.price)} · Average ${px(x.avg)}`);
}

// One rule as a tile: the figure now, a bar of how much of its limit is used, the limit, what to do.
const LOSS_IDS = new Set(["posloss", "bookloss", "day"]);
function RiskCard({ rule }) {
  const c = rule.card || {};
  const fmt = (x) => (x === null || x === undefined ? "—" : c.unit === "usd" ? money(x) : c.unit === "pct" ? `${(+x).toFixed(1)}%` : String(x));
  const shown = c.unit === "count" ? (c.value ? String(c.value) : "None") : LOSS_IDS.has(rule.id) && c.value > 0 ? `−${fmt(c.value)}` : fmt(c.value);
  const used = c.used === null || c.used === undefined ? null : c.used;
  const usedTxt = used === null ? "" : used > 100 ? ` · ${(used / 100).toFixed(1)}× the limit` : ` · ${used.toFixed(0)}% used`;
  const action = rule.status === "ok" ? "OK" : c.short || (rule.action && rule.action !== "—" ? rule.action : "");
  return (
    <div className={`rcard ${rule.status}`} title={`${rule.label} — ${rule.threshold}${rule.now ? `\nNow: ${rule.now}` : ""}${rule.action && rule.action !== "—" ? `\n${rule.action}` : ""}`}>
      <div className="rh">{rule.label}</div>
      <div className="rv">{shown}</div>
      <div className="rbar"><span style={{ width: `${Math.min(100, Math.max(0, used || 0))}%` }} /></div>
      {c.limitText ? <div className="rl">{c.limitText}</div> : c.unit !== "count" && c.limit > 0 ? <div className="rl">limit {fmt(c.limit)}{usedTxt}</div> : <div className="rl">{c.caption || "\u00a0"}</div>}
      {c.unit !== "count" && c.limit > 0 && c.caption ? <div className="rc">{c.caption}</div> : null}
      {action && <div className="ra">{action}</div>}
    </div>
  );
}
const RANK_ORDER = { flat: 0, cut: 1, watch: 2, ok: 3, na: 4 };
const byUrgency = (rules) => [...rules].sort((a, b) => RANK_ORDER[a.status] - RANK_ORDER[b.status]);

/*
 * The risk read-out for one account on the broker's statements: the rules now and the
 * replay of past statements. Shared by the Risk tab, the banner and the tab marker so they agree.
 */
/*
 * An account's risk limits: its own where set (settings.riskByAccount[id]), else the shared ones
 * set before limits were per account (settings.risk), else the defaults. An emptied box falls back.
 */
function limitsFor(settings, id) {
  const out = { ...RISK_DEFAULTS };
  for (const src of [settings.risk || {}, settings.riskByAccount?.[id] || {}])
    for (const [k, v] of Object.entries(src)) if (v !== "" && v !== null && isFinite(+v)) out[k] = +v;
  return out;
}

// Every last trading day Orient has printed for an account: all its daily statements, latest wins.
function expiriesOf(fs) {
  return fs ? orientExpiries(...(fs.settleDays || []).map((d) => d.lots), fs.lots) : new Map();
}

function riskOf(pf, settings, fills, a, today = new Date().toISOString().slice(0, 10)) {
  const fs = a.fromStatement;
  const limits = limitsFor(settings, a.id);
  const br = settings.brokers.find((b) => b.id === a.id) || { products: {} };
  const mine = fills.filter((f) => f.broker === a.id);
  const sizeOfFill = (f) => sizeOf(br.products?.[f.product] || {}, f.product);
  const rows = pf.rows.filter((r) => r.broker === a.id).map((r) => ({ product: r.product, lots: r.dir * r.lots, upnl: r.upnl, size: r.size, avg: r.avg, mark: r.mark, im: r.im }));
  const expiries = expiriesOf(fs);
  // A date typed in Settings wins over Orient's, leg by leg, as it does on the Positions tab.
  for (const [product, sp] of Object.entries(br.products || {})) {
    const legs = instrumentOf(product)?.legs || [];
    if (legs.length === 1 && sp?.expiry) expiries.set(`${legs[0].code}|${legs[0].month}`, sp.expiry);
  }
  const res = checkRules({
    closes: fs.closes || [], equityNow: fs.equity + fs.sinceClose, tne: a.TNE, im: a.IM, todayPnl: fs.sinceClose, rows,
    allFills: mine, fillsToday: mine.filter((f) => f.ts > `${fs.date}T23:59:59.999Z`), sizeOf: sizeOfFill, expiries, today, imPer: fs.imPer, minRatio: n(settings.limits?.minRatio),
  }, limits);
  // Every leg held, with its last trading day, nearest first.
  const held = new Map();
  for (const r of rows) if (r.lots) for (const l of instrumentOf(r.product)?.legs || []) {
    const k = `${l.code}|${l.month}`;
    const h = held.get(k) || { key: k, code: l.code, month: l.month, date: expiries.get(k) || null, in: [] };
    h.in.push(`${r.product} ${r.lots > 0 ? "+" : ""}${r.lots}`);
    held.set(k, h);
  }
  const legs = [...held.values()].map((h) => ({ ...h, days: h.date ? tradingDaysBetween(today, h.date) : null }))
    .sort((x, y) => (x.date ? 0 : 1) - (y.date ? 0 : 1) || String(x.date).localeCompare(String(y.date)) || x.key.localeCompare(y.key));
  return { res, limits, legs, rp: replay(fs.closes || [], mine, limits, sizeOfFill, n(settings.limits?.minRatio)) };
}
const LEVEL_RANK = { ok: 0, watch: 1, cut: 2, flat: 3 };

/*
 * MT5 spreads: which trades were spreads, and which readings are a guess.
 *
 * An MT5 report has no spread column. What it has is the Comment the placing system wrote on
 * each opening order, and that only settles a spread when it was crossed at market. A spread
 * that started as a resting limit carries two unrelated ids — the quoting leg a LADDER, the
 * leg crossed to cover it a fresh HEDGE — so no amount of reading pairs them and a person has
 * to. Those get their own section with the evidence beside them rather than being folded in
 * among the ones we are sure of.
 */
/*
 * Every account, and what feeds it.
 *
 * The desk runs Orient through TT, several MT5 logins and an OKX wallet at once, and each
 * takes a completely different thing: Orient sends password-protected zips, MT5 exports an
 * XLSX whose comments say which trades were spreads, OKX publishes no statement worth the
 * name and is read through its API.
 *
 * This tab used to be one Orient uploader and one MT5 uploader with no idea which account
 * anything belonged to. That held while there was one of each, and broke the moment there
 * were three MT5 logins — which is how a trader ended up putting an MT5 account into the
 * Orient slot: there was nowhere else for it to go.
 */
function AccountSourcesPanel({ settings, setSettings, stmtRows, mt5Reports, okxReadings, fills, goSettings }) {
  const sources = useMemo(
    () => accountSources({
      brokers: settings?.brokers ?? [],
      statements: stmtRows ?? [],
      mt5Reports: mt5Reports ?? [],
      okxReadings: okxReadings ?? 0,
      fills: fills ?? [],
    }),
    [settings, stmtRows, mt5Reports, okxReadings, fills],
  );
  const askNumbers = needsAccountNumbers(sources);

  const setKind = (id, kind) => {
    setSettings({
      ...settings,
      brokers: (settings.brokers ?? []).map((b) => (b.id === id ? { ...b, kind } : b)),
    });
  };
  const setAccountNo = (id, value) => {
    const no = String(value ?? "").trim();
    setSettings({
      ...settings,
      brokers: (settings.brokers ?? []).map((b) => (b.id === id ? { ...b, account: no } : b)),
    });
  };

  if (!sources.length) {
    return (
      <section className="panel">
        <div className="ph"><h2>Accounts<span className="dim">none yet</span></h2></div>
        <div className="empty">
          No accounts set up. <button className="btn ghost" onClick={goSettings}>Add one in Settings</button>,
          then come back here to feed it.
        </div>
      </section>
    );
  }

  return (
    <section className="panel">
      <div className="ph">
        <h2>Accounts<span className="dim">{sources.length}, and what feeds each</span></h2>
        <div className="actions"><button className="btn ghost" onClick={goSettings}>Add an account</button></div>
      </div>

      {askNumbers && (
        <div className="pb" style={{ paddingBottom: 0 }}>
          <div className="signin-err warn">
            <b>Two Orient accounts and no numbers set.</b> Every statement counts towards both, so both
            show the same figures. Put each account's Orient number below and they separate.
          </div>
        </div>
      )}

      <div className="tw">
        <table>
          <thead><tr>
            <th className="txt">Account</th><th className="txt">Kind</th><th className="txt">What it takes</th>
            <th>Loaded</th><th>Fills</th><th className="txt">Account number</th>
          </tr></thead>
          <tbody>
            {sources.map((s) => {
              const meta = kindMeta(s.kind);
              return (
                <tr key={s.id}>
                  <td className="txt">{s.name}
                    {s.currency !== "USD" && <span className="faint"> · {s.currency}</span>}</td>
                  <td className="txt">
                    <select className="cell" value={s.kind} onChange={(e) => setKind(s.id, e.target.value)}
                      aria-label={`What kind of account ${s.name} is`}>
                      {KINDS.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
                    </select>
                  </td>
                  <td className="txt faint">{meta.source}</td>
                  <td className={s.needsStatements ? "warn" : ""}>
                    {s.loaded ? `${s.loaded} ${s.unit}` : <span className="faint">none</span>}
                  </td>
                  <td>{s.fills ? s.fills.toLocaleString() : <span className="faint">—</span>}</td>
                  <td className="txt">
                    {/*
                      * Only where it decides something. An MT5 account carries its login in its
                      * id and an OKX wallet has one set of readings, so asking there would be a
                      * box that changes nothing — and a box that changes nothing is one somebody
                      * fills in wrongly and then trusts.
                      */}
                    {s.kind === "orient"
                      ? <input className="in cell" style={{ maxWidth: 160 }} defaultValue={(settings.brokers.find((b) => b.id === s.id)?.account) ?? ""}
                          placeholder={s.ambiguous ? "set it" : "all statements"}
                          onBlur={(e) => setAccountNo(s.id, e.target.value)}
                          aria-label={`Orient account number for ${s.name}`} />
                      : s.kind === "mt5" && s.login ? <span className="faint">{s.login}</span>
                      : <span className="faint">—</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="pb" style={{ paddingTop: 9 }}>
        <p className="faint" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.6 }}>
          {sources.some((s) => s.needsStatements) && (
            <><b className="warn">An account in amber has trades but no statements.</b> Its figures come from
            fills alone until you feed it.<br /></>
          )}
          <b>Orient</b> — {kindMeta("orient").note} Upload below.{" "}
          <b>MT5</b> — {kindMeta("mt5").note} An account is created for each login the first time you upload its report.{" "}
          <b>OKX</b> — {kindMeta("okx").note} Readings are taken on the Risk tab.
        </p>
      </div>
    </section>
  );
}

/*
 * Setting up the authenticator, and the ten codes that come with it.
 *
 * Shown once, in one sitting: scan, prove it works, then write the codes down. Splitting it
 * — enrol now, codes later — is how somebody ends up enrolled with no way back, and they
 * find out the day they drop their phone.
 */
function EnrolTotp({ onDone }) {
  const [step, setStep] = useState("start");   // start | verify | codes
  const [factor, setFactor] = useState(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [copied, setCopied] = useState(false);

  const begin = async () => {
    setBusy(true); setErr(null);
    try { setFactor(await auth.mfa.enrol()); setStep("verify"); }
    catch (e) { setErr(e.message || "Could not start that."); }
    finally { setBusy(false); }
  };

  const confirm = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await auth.mfa.verify(factor.id, code);
      /*
       * The codes are fetched AFTER the factor is proved, never before.
       *
       * Handing somebody ten recovery codes for an enrolment that then fails leaves them
       * holding codes for a second factor they do not have.
       */
      const r = await fetch("/api/recovery-codes", { method: "POST", headers: await authHeader() });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Set up, but your recovery codes could not be made.");
      setCodes(body.codes);
      setStep("codes");
    } catch (e2) {
      setErr(e2.message?.includes("Invalid") ? "That code was not right. Try the next one it shows." : (e2.message || "That did not work."));
    } finally { setBusy(false); }
  };

  const cancel = async () => { if (factor) await auth.mfa.cancelEnrolment(factor.id); onDone?.(); };

  return (
    <SignInPage>
      <div className="signin-card">
        {step === "start" && (<>
          <h2>Set up your authenticator</h2>
          <p className="lede">
            One more step before your book. From now on you will need your password and a six-digit
            code from your phone — so a stolen password on its own is worth nothing.
          </p>
          {err && <div className="signin-err">{err}</div>}
          <p className="faint" style={{ fontSize: 12, lineHeight: 1.6 }}>
            You will need an authenticator app. Google Authenticator, Authy, 1Password and the
            password manager built into your phone all work.
          </p>
          <button className="btn full" onClick={begin} disabled={busy}>{busy ? "Starting…" : "Start"}</button>
        </>)}

        {step === "verify" && (<>
          <h2>Scan this</h2>
          {err && <div className="signin-err">{err}</div>}
          {factor?.qr && (
            <div style={{ display: "grid", placeItems: "center", margin: "6px 0 10px" }}>
              {/* Supabase returns the QR as an SVG data URI. */}
              <img src={factor.qr} alt="Scan this with your authenticator app" width={196} height={196}
                style={{ background: "#fff", borderRadius: 6, border: "1px solid var(--line)" }} />
            </div>
          )}
          <p className="faint" style={{ fontSize: 11.5, margin: "0 0 10px", wordBreak: "break-all" }}>
            {/* The typed-in fallback, for a desktop authenticator with no camera. */}
            Can't scan? Type this key instead: <b className="num">{factor?.secret}</b>
          </p>
          <form onSubmit={confirm}>
            <F label="The six-digit code it shows" hint="It changes every thirty seconds">
              <input className="in num" inputMode="numeric" autoComplete="one-time-code" required autoFocus
                maxLength={6} placeholder="000000" value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
            </F>
            <button className="btn full" type="submit" disabled={busy || code.length !== 6}>
              {busy ? "Checking…" : "Confirm"}
            </button>
          </form>
          <button type="button" className="linklike" onClick={cancel}>Cancel</button>
        </>)}

        {step === "codes" && (<>
          <h2>Write these down</h2>
          <p className="lede">
            Ten one-time codes. If you lose your phone, one of these gets you back in — and without
            one, getting back in means a phone call and somebody taking your word for who you are.
          </p>
          <div className="num" style={{
            display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px 14px",
            background: "var(--panel2)", border: "1px solid var(--line)", borderRadius: 6,
            padding: "10px 12px", margin: "0 0 10px", fontSize: 13.5, letterSpacing: ".3px",
          }}>
            {(codes ?? []).map((c) => <span key={c}>{c}</span>)}
          </div>
          <button className="btn ghost full" onClick={() => {
            navigator.clipboard?.writeText((codes ?? []).join("\n")).then(() => setCopied(true), () => setCopied(false));
          }}>{copied ? "Copied" : "Copy them"}</button>
          <p className="faint" style={{ fontSize: 11.5, lineHeight: 1.6, margin: "10px 0" }}>
            <b>This is the only time they are shown.</b> Nobody can read them back to you — only a hash
            is kept — so if they are lost, the answer is ten new ones, not a lookup.
          </p>
          <button className="btn full" onClick={() => onDone?.()}>I have saved them</button>
        </>)}
      </div>
    </SignInPage>
  );
}

/*
 * The code, asked for at the start of a session.
 *
 * Password proves what they know; this proves what they hold. The whole point is that
 * somebody who has taken the first still cannot get in.
 */
function TotpChallenge({ factor, onDone }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [lost, setLost] = useState(false);
  const [recovery, setRecovery] = useState("");

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try { await auth.mfa.verify(factor.id, code); await onDone?.(); }
    catch (e2) {
      setErr(e2.message?.includes("Invalid") ? "That code was not right. Wait for the next one and try again." : (e2.message || "That did not work."));
      setBusy(false);
    }
  };

  const useRecovery = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/recovery-use", {
        method: "POST", headers: await authHeader(), body: JSON.stringify({ code: recovery }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "That code is not usable.");
      // The factor is gone, so the next thing they see is enrolling the phone in their hand.
      await onDone?.();
    } catch (e2) { setErr(e2.message); setBusy(false); }
  };

  return (
    <SignInPage>
      <div className="signin-card">
        <h2>{lost ? "Use a recovery code" : "Your six-digit code"}</h2>
        <p className="lede">
          {lost
            ? "One of the ten you saved when you set this up. It will remove the authenticator so you can set up the phone you have now."
            : "From your authenticator app. Your password alone is not enough to reach your book."}
        </p>
        {err && <div className="signin-err">{err}</div>}
        {lost ? (
          <form onSubmit={useRecovery}>
            <F label="Recovery code">
              <input className="in num" required autoFocus placeholder="ABCDE-FGHJK"
                value={recovery} onChange={(e) => setRecovery(e.target.value.toUpperCase())} />
            </F>
            <button className="btn full" type="submit" disabled={busy || recovery.trim().length < 8}>
              {busy ? "Checking…" : "Use it"}
            </button>
            <button type="button" className="linklike" onClick={() => { setLost(false); setErr(null); }}>
              I have my authenticator after all
            </button>
          </form>
        ) : (
          <form onSubmit={submit}>
            <F label="Code" hint="It changes every thirty seconds">
              <input className="in num" inputMode="numeric" autoComplete="one-time-code" required autoFocus
                maxLength={6} placeholder="000000" value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
            </F>
            <button className="btn full" type="submit" disabled={busy || code.length !== 6}>
              {busy ? "Checking…" : "Sign in"}
            </button>
            <button type="button" className="linklike" onClick={() => { setLost(true); setErr(null); }}>
              I have lost my authenticator
            </button>
          </form>
        )}
        <button type="button" className="linklike" onClick={() => auth.signOut()}>Sign out</button>
      </div>
    </SignInPage>
  );
}

/*
 * The number a client signs in with, shown to the client.
 *
 * They will be asked for it on the phone, they will be asked for it in an email, and the one
 * place they cannot look it up is the screen they are already signed in to — unless it is
 * here. The desk issued it; the client should not have to ring up to be told it again.
 */
function MyLoginPanel() {
  const [login, setLogin] = useState(undefined);   // undefined while loading, null if none
  useEffect(() => {
    let live = true;
    db.loadMyLogin?.().then((r) => { if (live) setLogin(r); }).catch(() => { if (live) setLogin(null); });
    return () => { live = false; };
  }, []);

  if (login === undefined || login === null) return null;

  const when = login.last_sign_in_at
    ? new Date(login.last_sign_in_at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <div className="pb">
      <p style={{ margin: "0 0 4px" }}>
        Your login ID is <b className="num" style={{ fontSize: 18, letterSpacing: ".5px" }}>{login.login_id}</b>
        {login.status !== "active" && <span className="pill bad" style={{ marginLeft: 8 }}>suspended</span>}
      </p>
      <p className="faint" style={{ margin: 0, fontSize: 11.5, lineHeight: 1.6 }}>
        Sign in with this and your password. It is the number to quote when you get in touch.
        {when && <> Last used {when}.</>}
        {/*
          * Said plainly, because a client who has been told "we are moving to login IDs"
          * will otherwise assume their email has stopped working and not try it.
          */}
        <br />Your email address still signs you in as well, for now.
      </p>
    </div>
  );
}

/*
 * The password an admin issued, changed before anything else happens.
 *
 * The desk types the first password, which means the desk knows it. Until it is replaced,
 * the account has a credential that two people hold and only one of them chose — so this
 * stands between the client and their book rather than beside it.
 */
function MustChangePassword({ onDone }) {
  const [pw, setPw] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const tooShort = pw.length > 0 && pw.length < 10;
  const mismatch = again.length > 0 && pw !== again;

  const submit = async (e) => {
    e.preventDefault();
    if (pw.length < 10 || pw !== again) return;
    setBusy(true); setErr(null);
    try {
      await auth.changePassword(pw);
      await onDone?.();
    } catch (e2) { setErr(e2.message || "That did not work."); setBusy(false); }
  };

  return (
    <SignInPage>
      <form className="signin-card" onSubmit={submit}>
        <h2>Choose your password</h2>
        <p className="lede">
          The password you were given was set by the desk, so somebody else knows it. Pick your own
          and nobody else will.
        </p>
        {err && <div className="signin-err">{err}</div>}
        <F label="New password" hint="At least 10 characters">
          <input className="in" type="password" autoComplete="new-password" required autoFocus
            value={pw} onChange={(e) => setPw(e.target.value)} />
        </F>
        {tooShort && <p className="faint" style={{ margin: "-4px 0 8px", fontSize: 11.5 }}>A few more characters.</p>}
        <F label="And again">
          <input className="in" type="password" autoComplete="new-password" required
            value={again} onChange={(e) => setAgain(e.target.value)} />
        </F>
        {mismatch && <p className="warn" style={{ margin: "-4px 0 8px", fontSize: 11.5 }}>Those two do not match.</p>}
        <button className="btn full" type="submit" disabled={busy || pw.length < 10 || pw !== again}>
          {busy ? "Saving…" : "Save it and carry on"}
        </button>
        <button type="button" className="linklike" onClick={() => auth.signOut()}>Sign out instead</button>
      </form>
    </SignInPage>
  );
}

function Mt5Panel({ settings, setSettings, reloadFills, reports, setReports, reportsError }) {
  const [pick, setPick] = useState(0);
  const [state, setState] = useState(null);         // [tone, text]
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(null);           // key of the expanded spread
  const fileRef = useRef(null);
  const hidden = Boolean(settings?.prefs?.hideFigures);

  const NO_TABLE = "MT5 reports can't be kept yet: the table hasn't been added to the database (supabase/migrations/0015_mt5_reports.sql). What you open now is shown but not kept.";

  // Loaded once, above, and shared with the account index — two readers of one list cannot
  // disagree about how many reports an account holds.
  useEffect(() => { if (reportsError) setState(reportsError); }, [reportsError]);

  /*
   * The MT5 account's OWN settings, not a copy of them.
   *
   * Contract sizes and leverage already live on the broker, where the scenario engine and the
   * guardrails read them. A second set kept for this screen would drift from the first, and
   * the two would disagree about what a position is worth on the day that mattered.
   */
  /*
   * EVERY MT5 LOGIN IS ITS OWN ACCOUNT.
   *
   * They are separate accounts at the broker — separate money, separate margin, separate
   * statements — so they are separate accounts here. Merged, the book nets one login's
   * longs against another's shorts and the margin tied up disappears from the screen.
   *
   * Contract sizes and leverage are read from whichever MT5 account has them set: a lot of
   * gold is a hundred ounces on every login, and asking a trader to type that once per
   * account is how one of them ends up different from the others.
   */
  const mt5Brokers = useMemo(
    () => (settings?.brokers ?? []).filter((b) => b.id === "mt5" || String(b.id).startsWith("mt5:")),
    [settings],
  );
  const specs = useMemo(() => {
    const out = {};
    for (const b of mt5Brokers) {
      for (const [sym, spec] of Object.entries(b.products ?? {})) {
        const have = out[sym] ?? {};
        out[sym] = {
          size: Number(have.size) > 0 ? have.size : spec?.size,
          margin: Number(have.margin) > 0 ? have.margin : spec?.margin,
          lev: Number(have.lev) > 0 ? have.lev : spec?.lev,
        };
      }
    }
    return out;
  }, [mt5Brokers]);
  const leverage = Number(mt5Brokers.find((b) => Number(b.leverage) > 0)?.leverage) || null;
  const opts = useMemo(() => ({ specs, leverage }), [specs, leverage]);

  const current = reports?.[pick] ?? reports?.[0] ?? null;

  /*
   * EVERY report at once, not the selected one.
   *
   * The placing algo can run leg A on one MT5 account and leg B on another, and when it
   * does, one account's report holds half of every spread. Read a file at a time, that desk
   * sees a screen of single legs and, worse, a screen of legs reported as having had no
   * partner — which is the alarm a naked position raises, and it would be false. Pooling
   * first turns the same files into the spreads they actually were.
   */
  const found = useMemo(() => spreadsAcross((reports ?? []).map((r) => r.report)), [reports]);
  const sum = useMemo(() => (found ? mt5Summarise(found) : null), [found]);
  const funds = current ? fundsOf(current.report) : null;
  const instruments = useMemo(() => (found ? instrumentsIn(found, specs, leverage) : []), [found, specs, leverage]);
  const unset = instruments.filter((i) => !i.ready);
  const peak = useMemo(() => (found ? peakMargin(found.settled, opts) : null), [found, opts]);
  const crossing = found ? found.settled.filter((x) => x.crossAccount).length : 0;

  /*
   * WHAT THE REPORT SAYS IT MADE, AGAINST WHAT THE BOOK MAKES OF IT.
   *
   * The report states a profit per position. The book works one out from the prices and the
   * contract size. The two agreeing is a check on the size; the two disagreeing is the
   * loudest signal available that it is wrong — a size out by a factor of ten gives a P&L
   * out by a factor of ten with every price on the screen still correct, and nobody catches
   * that by reading. So it is checked on screen rather than left to be discovered in a
   * month's figures.
   */
  const tie = useMemo(() => {
    if (!reports?.length) return null;
    const rows = reports.flatMap((r) => fillsFromMt5Report(r.report));
    if (!rows.length) return null;
    const stated = reports.reduce((t, r) => t + statedProfit(r.report), 0);
    const sizeFn = (b, product) => Number(specs?.[product]?.size) || 0;
    // Every size has to be set, or the book falls back to a default and the comparison
    // would report a disagreement that is really a missing setting.
    if (rows.some((f) => !sizeFn(null, f.product))) return { unknown: true };
    const bk = computeBook(rows, sizeFn, () => "fifo");
    const booked = Math.round(bk.realized.reduce((t, x) => t + x.pnl, 0) * 100) / 100;
    return { stated: Math.round(stated * 100) / 100, booked, agrees: Math.abs(booked - stated) < 0.01 };
  }, [reports, specs, leverage]);

  /*
   * One writer for every field on an instrument, so the three cannot drift apart.
   *
   * `size` is units per lot. `margin` is a fixed margin per lot the broker has told the
   * trader. `lev` is a leverage for this instrument alone. Margin beats leverage where both
   * are set — the same order scenario.js uses, because two places in one product disagreeing
   * about what a position ties up is worse than either answer.
   */
  /*
   * A size typed once reaches EVERY MT5 account.
   *
   * The instruments are the same on every login — the same gold, at the same broker, under
   * the same contract. Writing to one account only would leave the others on a default, and
   * the margin on those screens would be wrong by whatever factor the default happens to be,
   * with every price still correct.
   */
  const isMt5 = (b) => b.id === "mt5" || String(b.id).startsWith("mt5:");
  const setField = (symbol, field, value) => {
    const raw = String(value ?? "").replace(/[\s,]/g, "");
    const n = Number(raw);
    const kept = raw !== "" && Number.isFinite(n) && n > 0 ? n : "";
    setSettings({
      ...settings,
      brokers: (settings.brokers ?? []).map((b) => (!isMt5(b) ? b : {
        ...b,
        products: {
          ...(b.products ?? {}),
          [symbol]: { ...(b.products?.[symbol] ?? { size: "", margin: "", lev: "", note: "" }), [field]: kept },
        },
      })),
    });
  };
  const setLeverage = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return;
    setSettings({ ...settings, brokers: (settings.brokers ?? []).map((b) => (!isMt5(b) ? b : { ...b, leverage: n })) });
  };

  const upload = async (files) => {
    if (!files?.length) return;
    setBusy(true); setState(null);
    const opened = [], problems = [];
    for (const f of files) {
      try { opened.push(await openMt5File(f)); }
      catch (e) { problems.push(e.code === "NOT_MT5" ? e.message : `${f.name}: ${e.message}`); }
    }
    if (!opened.length) { setState(["bad", problems.join(" · ") || "Nothing could be opened."]); setBusy(false); return; }

    // The same export opened twice is one report. Counted against what is already on screen,
    // so the message below says what actually happened rather than what was dropped in.
    const have = new Set((reports ?? []).map((r) => r.checksum));
    const fresh = opened.filter((r) => !have.has(r.checksum));
    const repeats = opened.length - fresh.length;
    if (fresh.length) { setReports([...fresh, ...(reports ?? [])]); setPick(0); }
    try {
      if (fresh.length) await db.saveMt5Reports(fresh.map(toStoredMt5));

      /*
       * ONE UPLOAD, BOTH STORES.
       *
       * The sheet above is what the spread pairing reads. These fills are what the book,
       * the P&L and the cumulative table read. Keeping them in step used to be the
       * trader's job — drop the same file on Statements for spreads and on Fills for
       * P&L — and doing it once gave half an answer with nothing saying which half.
       *
       * The refs are built from the account and the MT5 ticket, so a report opened twice
       * adds nothing: the importer recognises its own rows.
       */
      let booked = 0;
      let madeAccounts = 0;
      if (fresh.length) {
        /*
         * An account per MT5 login, made here rather than left to be inferred.
         *
         * Nexus creates a broker account for any unknown id it finds in fills, but it names
         * it after the id and gives it a default capital — which is how an account called
         * `bmu14kypi` carrying a confident $100,000 appeared on this desk. Naming them
         * properly, and leaving capital at zero so the screen asks, is the difference
         * between a figure a trader set and one the software invented.
         */
        const wanted = new Map();
        for (const r of fresh) {
          const acct = String(r.report.account ?? "").trim();
          const id = mt5BrokerId(acct);
          if (!wanted.has(id)) wanted.set(id, { id, acct, report: r.report });
        }
        const have = new Set((settings.brokers ?? []).map((b) => b.id));
        const fresh2 = [...wanted.values()].filter((w) => !have.has(w.id));
        if (fresh2.length) {
          // Contract sizes already set on another MT5 login apply here too: same broker,
          // same instruments, same contract.
          const seed = (settings.brokers ?? []).find((b) => String(b.id).startsWith("mt5:") || b.id === "mt5");
          setSettings({
            ...settings,
            brokers: [...(settings.brokers ?? []), ...fresh2.map((w) => ({
              ...NEW_BROKER,
              id: w.id,
              name: mt5BrokerName(w.acct),
              currency: w.report.currency || "USD",
              leverage: Number(seed?.leverage) || NEW_BROKER.leverage,
              // Deliberately 0: capital deployed is the trader's figure, and the cumulative
              // table says "set it" rather than showing a return on a number nobody chose.
              capital: 0,
              products: { ...(seed?.products ?? {}) },
            }))],
          });
          madeAccounts = fresh2.length;
        }

        const rows = fresh.flatMap((r) => fillsFromMt5Report(r.report));
        if (rows.length) {
          const res = await db.addFills(rows);
          booked = res?.added ?? 0;
          if (booked) await reloadFills?.();
        }
      }

      setState(["ok", [
        fresh.length ? `${fresh.length} report${fresh.length === 1 ? "" : "s"} opened and kept` : null,
        booked ? `${booked} fills added to the book` : fresh.length ? "no new fills — already in the book" : null,
        madeAccounts ? `${madeAccounts} MT5 account${madeAccounts === 1 ? "" : "s"} created — set the capital in Settings` : null,
        repeats ? `${repeats} already here` : null, ...problems,
      ].filter(Boolean).join(" · ")]);
    } catch (e) {
      // Opened but not kept is not a failure to read: the report is on screen either way, and
      // the message has to say which of the two went wrong.
      setState([e.code === "NO_TABLE" || e.code === "NO_ROOM" ? "warn" : "bad",
                e.code === "NO_TABLE" ? NO_TABLE : `Opened, but not kept: ${e.message}`]);
    }
    setBusy(false);
    if (fileRef.current) fileRef.current.value = "";
  };

  const remove = async (r) => {
    const typed = window.prompt(`Delete ${r.fileName} from RAMP?\n\nYour own copy of the file is not affected.\n\nType DELETE to confirm.`);
    if (typed === null) return;
    if (typed.trim() !== "DELETE") { setState(["warn", "Not deleted — type DELETE to confirm."]); return; }
    try { await db.deleteMt5Report(r.checksum); }
    catch (e) { if (e.code !== "NO_TABLE") { setState(["bad", `Couldn't delete it: ${e.message}`]); return; } }
    setReports((list) => list.filter((x) => x.checksum !== r.checksum));
    setPick(0);
  };

  const cents = (v) => (v === null || v === undefined || !isFinite(v) ? "—" : (v < 0 ? "-" : "") + "$" + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const show = (v) => (hidden ? "•••" : cents(v));
  const lots = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(2));
  const px = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 3 }));
  const when = (sec) => (sec === null || sec === undefined ? "—"
    : new Date(sec * 1000).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }));
  const pc = (v) => (v > 0 ? "ok" : v < 0 ? "bad" : "");
  const nameOf = (s) => s.legs.map((l) => l.symbol).join(" / ");

  if (reports === null) return null;

  return (
    <section className="panel">
      <div className="ph">
        <h2>MT5 spreads<span className="dim">
          {found.accounts.length > 1
            ? `paired across ${found.accounts.length} accounts`
            : "read from the comment on each opening order"}
        </span></h2>
        <div className="actions">
          <input ref={fileRef} type="file" accept=".xlsx,.xlsm,.xls" multiple hidden
            onChange={(e) => upload([...(e.target.files || [])])} />
          <button className="btn ghost" disabled={busy} onClick={() => fileRef.current?.click()}>
            {busy ? "Opening…" : "Upload an MT5 report"}
          </button>
        </div>
      </div>

      {/*
        * A success is not a warning.
        *
        * The error box is amber or red, and putting "1 report opened and kept" inside it
        * tells a trader something went wrong with the thing that just went right. Only the
        * two failure tones get the box; a plain confirmation is plain text.
        */}
      {state && <div className="pb" style={{ paddingBottom: 0 }}>
        {state[0] === "ok"
          ? <p className="dim" style={{ margin: 0, fontSize: 12 }}>{state[1]}</p>
          : <div className={`signin-err ${state[0] === "bad" ? "" : "warn"}`}>{state[1]}</div>}
      </div>}

      {!reports.length || !current ? (
        <div className="empty">
          No MT5 reports yet. In MetaTrader 5: <b>View → Toolbox → History</b>, right-click,
          then <b>Report → XLSX</b>. Upload the file here. It has to include the <b>Orders</b>
          section — that is where the spread tags are.
        </div>
      ) : (
        <>
          <div className="pb" style={{ paddingBottom: 0, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <select className="cell" style={{ minWidth: 320, maxWidth: "100%" }} value={pick}
              onChange={(e) => setPick(Number(e.target.value))} aria-label="Which report">
              {reports.map((r, i) => (
                <option key={r.checksum} value={i}>
                  {r.report.broker || "MT5"} · {r.report.account || r.fileName} · {r.report.from} – {r.report.to}
                </option>
              ))}
            </select>
            <button className="linklike" onClick={() => remove(current)}>Delete this report</button>
          </div>

          <div className="strip">
            <div className="kpi"><label>Spreads</label><b>{found.settled.length}</b>
              <span className="faint" style={{ fontSize: 11 }}>
                {crossing ? `${crossing} across two accounts` : `${found.settled.length * 2} legs`}
                {found.half.length ? `, ${found.half.length} unpaired` : ", none unpaired"}
              </span></div>
            <div className="kpi"><label>Net P&amp;L</label><b className={pc(sum.net)}>{show(sum.net)}</b>
              <span className="faint" style={{ fontSize: 11 }}>
                {reports.length > 1 ? `every leg across ${reports.length} reports` : "every leg in this report"}
              </span></div>
            <div className="kpi"><label>Peak margin</label>
              <b>{unset.length ? <span className="faint">set sizes</span> : show(peak.peak)}</b>
              <span className="faint" style={{ fontSize: 11 }}>{leverage ? `at ${leverage}× on notional` : "no leverage set"}</span></div>
            <div className="kpi"><label>To confirm</label>
              <b className={found.candidate.length ? "warn" : ""}>{found.candidate.length}</b>
              <span className="faint" style={{ fontSize: 11 }}>
                {found.candidate.length ? "not tagged as pairs" : "every leg carried a tag"}
              </span></div>
          </div>

          {/*
            * Equity and own funds, side by side.
            *
            * MT5 counts the broker's credit facility inside Equity. That is right for margin —
            * the broker holds margin against it — and wrong for "what is actually ours". On
            * this desk the two have different signs, so showing only the first would be true
            * and misleading at the same time.
            */}
          {tie && !tie.unknown && !tie.agrees && (
            <div className="pb" style={{ paddingTop: 10, paddingBottom: 0 }}>
              <div className="signin-err warn">
                <b>The book and the report disagree.</b> These reports state{" "}
                {hidden ? "•••" : cents(tie.stated)} of profit; worked out from the prices and the
                contract sizes set below, the same trades come to {hidden ? "•••" : cents(tie.booked)}.
                That is almost always a contract size — check <b>units per lot</b> below against what
                the broker says a lot is.
              </div>
            </div>
          )}
          {tie && !tie.unknown && tie.agrees && (
            <div className="pb" style={{ paddingTop: 10, paddingBottom: 0 }}>
              <p className="faint" style={{ margin: 0, fontSize: 11.5 }}>
                The book makes {hidden ? "•••" : cents(tie.booked)} of these trades, which is what the
                report states — so the contract sizes are right.
              </p>
            </div>
          )}
          {funds && funds.credit > 0 && (
            <div className="pb" style={{ paddingTop: 10, paddingBottom: 0 }}>
              <p className="faint" style={{ margin: 0, fontSize: 11.5 }}>
                Equity {show(funds.equity)} includes a credit facility of {show(funds.credit)}.
                Own funds: <b className={pc(funds.ownFunds)}>{show(funds.ownFunds)}</b>.
              </p>
            </div>
          )}

          <div className="tw">
            <table>
              <thead><tr>
                <th className="txt">Opened</th><th className="txt">Spread</th><th>Lots</th><th className="txt">Closed</th>
                <th>Notional</th><th>Margin</th><th>Net P&amp;L</th><th className="txt">Pairing</th>
              </tr></thead>
              <tbody>
                {found.settled.map((s) => {
                  const m = spreadMargin(s, opts);
                  const isOpen = open === s.key;
                  return (
                    <React.Fragment key={s.key}>
                      <tr>
                        <td className="txt"><button className="linklike" onClick={() => setOpen(isOpen ? null : s.key)}>
                          {isOpen ? "▾" : "▸"} {when(s.openedAt)}</button></td>
                        <td className="txt">{nameOf(s)}</td>
                        <td>{lots(s.legs[0].volume)}</td>
                        <td className="txt faint">{when(s.closedAt)}</td>
                        <td>{m.notional === null ? <span className="faint">—</span> : show(m.notional)}</td>
                        <td>{m.margin === null ? <span className="faint">{m.missing[0] ?? "—"}</span> : show(m.margin)}</td>
                        <td className={pc(s.net)}><b>{show(s.net)}</b></td>
                        <td className="txt"><span className="pill ok">paired</span>
                          {s.crossAccount && <span className="pill dim" style={{ marginLeft: 4 }}
                            title="One leg on each account — a trade no single statement shows">2 accounts</span>}</td>
                      </tr>
                      {isOpen && (
                        <tr><td colSpan={8} style={{ background: "var(--panel2)" }}>
                          <table style={{ width: "100%" }}>
                            <thead><tr>
                              <th className="txt">Leg</th><th className="txt">Side</th><th>Lots</th><th>Open</th>
                              <th>Close</th><th>Notional</th><th>Margin</th><th>P&amp;L</th>
                            </tr></thead>
                            <tbody>
                              {s.legs.map((l) => {
                                const lm = legMargin(l, opts);
                                return (
                                  <tr key={l.id}>
                                    <td className="txt"><span className="legtag">{l.leg}</span> {l.symbol}
                                      {found.accounts.length > 1 && l.account && <span className="faint"> · {l.account}</span>}</td>
                                    <td className="txt"><span className={`pill ${l.side === "buy" ? "ok" : "bad"}`}>{l.side}</span></td>
                                    <td>{lots(l.volume)}</td>
                                    <td>{px(l.openPrice)}</td>
                                    <td>{px(l.closePrice)}</td>
                                    <td>{lm.notional === null ? <span className="faint">—</span> : show(lm.notional)}</td>
                                    <td>{lm.margin === null ? <span className="faint">—</span> : show(lm.margin)}</td>
                                    <td className={pc(l.net)}>{show(l.net)}</td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                          <p className="faint" style={{ margin: "7px 0 2px", fontSize: 11 }}>
                            Paired by the comment MT5 carries on both opening orders:{" "}
                            <code>{s.key}:A</code> and <code>{s.key}:B</code>.
                          </p>
                        </td></tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
              <tfoot><tr>
                <td className="txt">{found.settled.length} spread{found.settled.length === 1 ? "" : "s"}</td>
                <td colSpan={5}></td>
                <td className={pc(sum.netSettled)}><b>{show(sum.netSettled)}</b></td>
                <td></td>
              </tr></tfoot>
            </table>
          </div>

          {found.candidate.length > 0 && (
            <div className="pb">
              <h3 style={{ margin: "2px 0 7px", fontSize: 13 }}>Confirm these with the dealer</h3>
              <p className="faint" style={{ marginTop: 0, fontSize: 11.5, lineHeight: 1.6 }}>
                A spread crossed at market stamps both legs with one id. A spread that started as a
                resting limit does not — the quoting leg rests under a <code>LADDER…</code> and the leg
                crossed to cover it is sent under a fresh, unrelated <code>HEDGE…</code>. Nothing in the
                report links them, so these are <b>not</b> counted as spreads above.
              </p>
              <div className="tw"><table>
                <thead><tr><th className="txt">Opened</th><th className="txt">Looks like</th><th>Gap</th>
                  <th>Net if paired</th><th className="txt">Evidence</th></tr></thead>
                <tbody>
                  {found.candidate.map((s) => (
                    <tr key={s.key}>
                      <td className="txt">{when(s.openedAt)}</td>
                      <td className="txt">{nameOf(s)}</td>
                      <td>{s.apartSec}s</td>
                      <td className={pc(s.net)}>{show(s.net)}</td>
                      <td className="txt faint">{s.legs.map((l) => l.tag).join(" + ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </div>
          )}

          {found.half.length > 0 && (
            <div className="pb">
              <h3 style={{ margin: "2px 0 7px", fontSize: 13 }}>One leg only</h3>
              <p className="faint" style={{ marginTop: 0, fontSize: 11.5, lineHeight: 1.6 }}>
                Either the partner leg was refused and taken straight back off under <code>UNWIND</code> —
                a position that was, however briefly, one side of a market with nothing against it — or it
                is sitting in a report you have not uploaded. The algo can run leg A on one MT5 account
                and leg B on another{found.accounts.length > 1 ? `; ${found.accounts.length} accounts are loaded here` : ", and only one account is loaded here"}.
                Upload the other account's report and these pair themselves.
              </p>
              <div className="tw"><table>
                <thead><tr><th className="txt">Opened</th><th className="txt">Leg</th><th>Lots</th>
                  <th>Margin</th><th>P&amp;L</th><th className="txt">Partner</th></tr></thead>
                <tbody>
                  {found.half.map((s) => {
                    const lm = legMargin(s.legs[0], opts);
                    return (
                      <tr key={s.key + s.legs[0].id}>
                        <td className="txt">{when(s.openedAt)}</td>
                        <td className="txt"><span className="legtag">{s.legs[0].leg}</span> {s.legs[0].symbol}{" "}
                          <span className={`pill ${s.legs[0].side === "buy" ? "ok" : "bad"}`}>{s.legs[0].side}</span></td>
                        <td>{lots(s.legs[0].volume)}</td>
                        <td>{lm.margin === null ? <span className="faint">—</span> : show(lm.margin)}</td>
                        <td className={pc(s.net)}>{show(s.net)}</td>
                        <td className="txt warn">not in this report</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table></div>
            </div>
          )}

          <div className="pb">
            <h3 style={{ margin: "2px 0 7px", fontSize: 13 }}>How margin is worked out</h3>
            {unset.length > 0 && (
              <div className="signin-err warn" style={{ marginBottom: 9 }}>
                {unset.length === 1 ? "One instrument has" : `${unset.length} instruments have`} no contract
                size set, so no margin is shown for the spreads that use {unset.length === 1 ? "it" : "them"}.
                An unset size is not a margin of zero.
              </div>
            )}
            <div className="tw">
              <table>
                <thead><tr>
                  <th className="txt">Instrument</th><th>Units per lot</th>
                  <th className="txt">Worked out from</th><th>Leverage</th><th>Margin per lot</th>
                </tr></thead>
                <tbody>
                  {instruments.map((i) => (
                    <tr key={i.symbol}>
                      <td className="txt">{i.symbol}</td>
                      <td><input className="in cell" style={{ maxWidth: 110, textAlign: "right" }} defaultValue={i.units ?? ""} placeholder="not set"
                        onBlur={(e) => setField(i.symbol, "size", e.target.value)} aria-label={`Units per lot for ${i.symbol}`} /></td>
                      <td className="txt">
                        {i.basis === "margin" ? <span className="pill ok">margin per lot</span>
                          : i.basis === "leverage" ? <span className="pill dim">its own leverage</span>
                          : i.basis === "account" ? <span className="faint">the account's {leverage}×</span>
                          : <span className="warn">nothing set</span>}
                      </td>
                      <td><input className="in cell" style={{ maxWidth: 110, textAlign: "right" }} defaultValue={i.lev ?? ""} placeholder={leverage ? `${leverage} (account)` : "not set"}
                        onBlur={(e) => setField(i.symbol, "lev", e.target.value)} aria-label={`Leverage for ${i.symbol}`} /></td>
                      <td><input className="in cell" style={{ maxWidth: 110, textAlign: "right" }} defaultValue={i.margin ?? ""} placeholder="not set"
                        onBlur={(e) => setField(i.symbol, "margin", e.target.value)} aria-label={`Margin per lot for ${i.symbol}`} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="fields" style={{ marginTop: 10 }}>
              <F label="The account's leverage" hint="used where an instrument sets neither">
                <select className="in" style={{ maxWidth: 140 }} value={leverage ?? 100} onChange={(e) => setLeverage(e.target.value)}>
                  {LEVERAGES.map((l) => <option key={l} value={l}>{l}×</option>)}
                </select>
              </F>
            </div>
            <p className="faint" style={{ margin: "9px 0 0", fontSize: 11.5, lineHeight: 1.6 }}>
              <b>Margin per lot wins where you set one.</b> It is a figure the broker has fixed and will
              hold whatever the market does; a leverage says "hold a fraction of what it is worth" and
              follows the price. Where you have been told a margin, that is the fact and the fraction is
              the estimate. Otherwise margin per leg = lots × units per lot × entry price ÷ leverage.
              Either way a spread's margin is the two legs <b>added together — no offset</b>. These are
              the MT5 account's own settings, shared with the Risk and Scenarios tabs.
              {current.report.leverage && leverage && current.report.leverage !== leverage ? (
                <> The report itself prints <b>1:{current.report.leverage}</b>, which is <b>not</b> what
                margin is worked out at here — at {current.report.leverage}× these figures would be{" "}
                {(current.report.leverage / leverage).toFixed(0)}× smaller.</>
              ) : null}
            </p>
          </div>
        </>
      )}
    </section>
  );
}

function GuardPanel({ pf, settings, setSettings, view, fills }) {
  const [showLimits, setShowLimits] = useState(() => new Set());   // account ids with the limits open
  const [showReplay, setShowReplay] = useState(false);
  const [openDays, setOpenDays] = useState(() => new Set());
  const toggleDay = (k) => setOpenDays((o) => { const n2 = new Set(o); if (n2.has(k)) n2.delete(k); else n2.add(k); return n2; });
  const setLimit = (id, k, v) => setSettings((s) => ({ ...s, riskByAccount: { ...(s.riskByAccount || {}), [id]: { ...(s.riskByAccount?.[id] || {}), [k]: v === "" ? "" : +v } } }));
  const resetLimits = (id) => setSettings((s) => { const r = { ...(s.riskByAccount || {}) }; delete r[id]; return { ...s, riskByAccount: r }; });
  const toggleLimits = (id) => setShowLimits((o) => { const n2 = new Set(o); if (n2.has(id)) n2.delete(id); else n2.add(id); return n2; });
  const today = new Date().toISOString().slice(0, 10);
  const accts = pf.accounts.filter((a) => a.fromStatement && (view === "all" || a.id === view));
  const others = pf.accounts.filter((a) => !a.fromStatement && (view === "all" || a.id === view));
  const day = (d) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });

  return (
    <section className="panel">
      <div className="ph"><h2>Risk<span className="dim">When positions are getting out of hand, and what to do — on your fills and Orient's statements</span></h2></div>
      <div className="pb">
        {!accts.length && <div className="faint">The guardrails run on an account's daily statements. Upload them in the Statements tab.</div>}
        {accts.map((a) => {
          const fs = a.fromStatement;
          const { res, rp, limits, legs } = riskOf(pf, settings, fills, a);
          const own = settings.riskByAccount?.[a.id] || {};
          const custom = Object.values(own).some((v) => v !== "" && v !== null && v !== undefined);
          const flagged = rp.days.filter((d) => d.flags.length);
          return (
            <div key={a.id} style={{ marginBottom: 16 }}>
              <div style={{ marginBottom: 6, display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}><b>{a.name}</b>
                
                {res.bankroll && <span className="faint" style={{ fontSize: 11 }}> · bankroll {money(res.bankroll.amount)} ({res.bankroll.from === "previous month" ? `Orient's equity on ${day(res.bankroll.baseDate)}` : `first statement, ${day(res.bankroll.baseDate)}`}{res.bankroll.cash ? `, ${signed(res.bankroll.cash)} moved in/out since` : ""})</span>}
              <span style={{ flex: 1 }} />
                <button className="btn ghost" style={{ fontSize: 11 }} onClick={() => toggleLimits(a.id)}>{a.name}'s limits{custom ? " (own)" : " (default)"} {showLimits.has(a.id) ? "▾" : "▸"}</button>
              </div>
              {showLimits.has(a.id) && (
                <div style={{ border: "1px solid var(--line)", borderRadius: 4, padding: "8px 12px", marginBottom: 10 }}>
                  <div className="fg" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", alignItems: "end" }}>
                    {RISK_FIELDS.map(([k, label]) => (
                      <F key={k} label={label}><input className="in" type="number" step="any" value={own[k] ?? ""} onChange={(e) => setLimit(a.id, k, e.target.value)} placeholder={`${limits[k]}${own[k] === undefined || own[k] === "" ? " (default)" : ""}`} aria-label={`${a.name}: ${label}`} /></F>
                    ))}
                  </div>
                  <div className="faint" style={{ fontSize: 11, marginTop: 6 }}>
                    These apply to {a.name} only; an empty box uses the default shown. The TNE / IM floor ({n(settings.limits?.minRatio) || 200}%) is set once in Settings for every account.
                    {custom && <> <button className="btn ghost" style={{ padding: "0 8px", fontSize: 11 }} onClick={() => resetLimits(a.id)}>Back to defaults</button></>}
                  </div>
                </div>
              )}
              <div className={LEVEL_CLASS[res.level.level]} style={{ border: "1px solid currentColor", borderRadius: 4, padding: "8px 12px", marginBottom: 10 }}>
                <b style={{ fontSize: 15 }}>{res.level.level === "ok" ? "🟢" : res.level.level === "watch" ? "🟠" : res.level.level === "cut" ? "🔴" : "⛔"} {res.level.title}</b>
                {res.level.all.length > 0 && <span style={{ fontSize: 12 }}> · {res.level.all.length} warning{res.level.all.length === 1 ? "" : "s"} — the cards below say what to do</span>}
              </div>

              <div className="riskcards" style={{ margin: "0 0 12px" }}>
                {byUrgency(res.rules).map((r) => <RiskCard key={r.id} rule={r} />)}
              </div>
              {res.budget && (
                <div className="tw" style={{ marginBottom: 8 }}>
                  <table>
                    <thead><tr><th className="txt">Drawdown</th><th>Peak trading P/L</th><th>Now</th><th>Below the peak</th><th>More loss before caution ({limits.ddWarnPct}%)</th><th>…before half size ({limits.ddHalfPct}%)</th><th>…before go flat ({limits.ddFlatPct}%)</th><th>Today's loss room</th></tr></thead>
                    <tbody><tr>
                      <td className="txt"><b>From the peak</b><div className="faint" style={{ fontSize: 10 }}>{res.budget.peakDate === "now" ? "peak is today" : `peak on ${day(res.budget.peakDate)}`} · deposits taken out</div></td>
                      <td className={pc(res.budget.peak)}>{signed(res.budget.peak)}</td>
                      <td className={pc(res.budget.now)}>{signed(res.budget.now)}</td>
                      <td className={res.budget.ddPct >= limits.ddHalfPct ? "bad" : res.budget.ddPct >= limits.ddWarnPct ? "warn" : ""}><b>{money(res.budget.dd)}</b> · {res.budget.ddPct.toFixed(1)}%</td>
                      {[res.budget.toWarn, res.budget.toHalf, res.budget.toFlat, res.budget.today].map((x, i) => (
                        <td key={i} className={x <= 0 ? "bad" : ""}>{x <= 0 ? <b>passed</b> : money(x)}</td>
                      ))}
                    </tr></tbody>
                  </table>
                </div>
              )}

              {res.positions.length > 0 && (
                <div className="tw" style={{ marginTop: 8 }}>
                  <table>
                    <thead><tr><th className="txt">Position</th><th>Lots</th><th>Average</th><th>Price now</th><th>Open P/L</th><th>% of bankroll</th><th>Exit price ({limits.posLossPct}% loss)</th><th className="txt">Status</th><th className="txt">What to do</th></tr></thead>
                    <tbody>{res.positions.map((p) => (
                      <tr key={p.product}>
                        <td className="txt"><b>{p.product}</b></td>
                        <td>{p.lots > 0 ? `+${p.lots}` : p.lots}</td>
                        <td>{+(+p.avg).toFixed(4)}</td>
                        <td>{p.mark !== undefined ? +(+p.mark).toFixed(4) : "—"}</td>
                        <td className={pc(p.upnl)}>{signed(p.upnl)}</td>
                        <td className={p.lossPct > 0 ? "bad" : "ok"}>{(-p.lossPct).toFixed(1)}%</td>
                        <td><b>{p.exit ?? "—"}</b></td>
                        <td className="txt"><span className={STATUS_PILL[p.status][0]}>{STATUS_PILL[p.status][1]}</span></td>
                        <td className={`txt ${p.status === "cut" ? "bad" : p.status === "watch" ? "warn" : "faint"}`} style={{ fontSize: 12 }}>{p.action}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                  <div className="faint" style={{ fontSize: 11, marginTop: 4 }}>Exit price = where this position's loss reaches {limits.posLossPct}% of the bankroll. Set it as a stop in TT.</div>
                </div>
              )}

              {legs.length > 0 && (
                <div className="tw" style={{ marginTop: 8 }}>
                  <table>
                    <thead><tr><th className="txt">Expiry dates</th><th className="txt">Held in</th><th>Last trading day</th><th>Trading days left</th><th className="txt">Status (out or rolled {limits.expiryDays} trading days before)</th></tr></thead>
                    <tbody>{legs.map((l) => {
                      const st = l.days === null ? null : l.days < 0 ? ["bad", "Expired — check it is closed"] : l.days <= limits.expiryDays ? ["bad", "Roll or close now"] : l.days <= limits.expiryDays + 5 ? ["warn", `Plan the roll — ${l.days - limits.expiryDays} trading day${l.days - limits.expiryDays === 1 ? "" : "s"} to the deadline`] : ["ok", "Fine"];
                      return (
                        <tr key={l.key}>
                          <td className="txt"><b>{l.code} {MONTHS[+l.month.slice(4) - 1]}{l.month.slice(2, 4)}</b></td>
                          <td className="txt dim" style={{ fontSize: 12 }}>{l.in.join(" · ")}</td>
                          <td>{l.date ? formatExpiry(l.date) : "—"}</td>
                          <td className={st ? st[0] : "faint"}><b>{l.days ?? "—"}</b></td>
                          <td className={`txt ${st ? st[0] : "faint"}`} style={{ fontSize: 12 }}>{st ? st[1] : "Not on Orient's statements yet"}</td>
                        </tr>
                      );
                    })}</tbody>
                  </table>
                  <div className="faint" style={{ fontSize: 11, marginTop: 4 }}>Last trading days from Orient's Open Position files (a date typed in Settings → products wins). Trading days count weekdays from today; exchange holidays are not taken out.</div>
                </div>
              )}

              {res.funding && res.funding.toCap > 0 && (
                <div className="warn" style={{ fontSize: 12, marginTop: 6 }}>
                  To hold today's size at TNE / IM {n(settings.limits?.minRatio) || 200}% the account needs {money(res.funding.needAtCap)} of equity: <b>{money(res.funding.toCap)} more</b> than it has
                  {res.funding.toCall > 0 ? <>; and <b>{money(res.funding.toCall)}</b> just to cover the margin (a margin call)</> : null}.
                  {" "}The rules say cut first; adding money to keep a losing size is how the August–September losses grew.
                </div>
              )}
              {res.roomLots && Object.keys(res.roomLots).length > 0 && (
                <div className="faint" style={{ fontSize: 11, marginTop: 4 }}>
                  Room above TNE / IM {n(settings.limits?.minRatio) || 200}%: {money(res.room)} of margin — about {Object.entries(res.roomLots).map(([k, n]) => `${n} ${k}`).join(" · ")} at the margin Orient has charged per spread.
                </div>
              )}

              <div style={{ marginTop: 10 }}>
                <button className="btn ghost" style={{ fontSize: 11 }} onClick={() => setShowReplay((x) => !x)}>
                  Replay: these rules on your statements, {fs.closes?.length ? `${day(fs.closes[0].date)} – ${day(fs.closes[fs.closes.length - 1].date)}` : ""} {showReplay ? "▾" : "▸"}
                </button>
                {Object.keys(rp.first).length > 0 && (
                  <span className="faint" style={{ fontSize: 11 }}> First warnings: {Object.entries(rp.first).sort((x, y) => x[1].localeCompare(y[1])).map(([id, d]) => `${RULE_NAMES[id] || id} ${day(d)}`).join(" · ")}
                    {rp.flat && rp.flat.saved > 0 && <span className="warn"> · going flat on {day(rp.flat.date)} would have avoided {money(rp.flat.saved)} of losses that followed</span>}
                  </span>
                )}
              </div>
              {showReplay && (() => {
                const L = limits;
                const cls = (st) => (st === "flat" || st === "cut" ? "bad" : st === "watch" ? "warn" : "");
                const over = (v, lim) => (v < lim ? `over by ${money(lim - v)}` : `room ${money(v - lim)}`);   // both negative-signed losses
                const sub = (t) => <div className="faint" style={{ fontSize: 10, whiteSpace: "nowrap" }}>{t}</div>;
                const levelTxt = { ok: "OK", watch: "Caution", cut: "Reduce", flat: "Go flat" };
                // What was open at each close, from that day's Open Position file: spreads as traded, then outrights.
                const lotsOn = new Map((fs.settleDays || []).map((x) => [x.date, x.lots]));
                const positionsOn = (date, im) => {
                  if (!lotsOn.has(date)) return <span className="faint">{im ? "no file" : "flat"}</span>;
                  const list = openPositionsText(lotsOn.get(date));
                  return list.length ? list.map((t, i) => <div key={i} style={{ whiteSpace: "nowrap" }}>{t}</div>) : <span className="faint">flat</span>;
                };
                const csv = () => {
                  const blob = new Blob([replayCsv(rp, (date) => (lotsOn.has(date) ? openPositionsText(lotsOn.get(date)).join(" | ") || "flat" : ""))], { type: "text/csv" });
                  const link = document.createElement("a");
                  link.href = URL.createObjectURL(blob); link.download = `risk-replay-${a.name.replace(/\W+/g, "-")}.csv`; link.click();
                  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
                };
                return (
                  <div style={{ marginTop: 6 }}>
                    <div className="faint" style={{ fontSize: 11, margin: "0 0 4px" }}>
                      Every rule on every close. Where a rule was close to or past its limit, the line underneath gives the limit that day and how far over it was. Limits in $ come from that month's bankroll, shown when it changes.
                      {" "}<button className="btn ghost" style={{ padding: "0 8px", fontSize: 11 }} onClick={csv}>Download CSV</button>
                    </div>
                    <div className="tw">
                      <table className="postable">
                        <thead><tr>
                          <th className="txt">Close</th>
                          <th className="txt">Open positions<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>from Orient's file, spreads paired</div></th>
                          <th>Equity<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>bankroll</div></th>
                          <th>Trading P/L<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>to date</div></th>
                          <th>Day<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>limit −{L.dayLossPct}% of bankroll</div></th>
                          <th>Open P/L<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>limit −{L.bookLossPct}% of bankroll</div></th>
                          <th>TNE / IM<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>floor {n(settings.limits?.minRatio) || 200}%</div></th>
                          <th>To hold this size, add<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>to get back to {n(settings.limits?.minRatio) || 200}%</div></th>
                          <th>Below peak<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>{L.ddWarnPct}% · {L.ddHalfPct}% · {L.ddFlatPct}%</div></th>
                          <th className="txt">Added to a losing position<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>averaging down — never allowed</div></th>
                          <th>Margin excess<div className="faint" style={{ fontSize: 10, fontWeight: 400 }}>never below $0</div></th>
                          <th className="txt">Level</th>
                          <th className="txt">What to do</th>
                        </tr></thead>
                        <tbody>
                          {rp.days.map((d) => {
                            const k = d.checks;
                            const dk = `${a.id}|${d.date}`, isOpen = openDays.has(dk);
                            return (
                              <React.Fragment key={d.date}>
                              <tr>
                                <td className="txt" style={{ whiteSpace: "nowrap" }}>
                                  <button className="btn ghost" style={{ padding: "0 6px", fontSize: 11, marginRight: 4 }} aria-expanded={isOpen} onClick={() => toggleDay(dk)}>{isOpen ? "▾" : "▸"}</button>
                                  <b>{day(d.date)}</b>
                                </td>
                                <td className="txt" style={{ fontSize: 11, minWidth: 150 }}>{positionsOn(d.date, d.im)}</td>
                                <td>{money(d.equity)}{(rp.days[rp.days.indexOf(d) - 1]?.checks.bankroll !== k.bankroll) && sub(`bankroll ${money(k.bankroll)}`)}</td>
                                <td className={pc(d.perf)}>{signed(d.perf)}</td>
                                <td className={cls(k.day.status)}>{d.day ? signed(d.day) : "—"}{k.day.status !== "ok" && sub(`limit ${signed(k.day.limit)} · ${over(d.day, k.day.limit)}`)}</td>
                                <td className={cls(k.open.status)}>{d.upl ? signed(d.upl) : "—"}{k.open.status !== "ok" && sub(`limit ${signed(k.open.limit)} · ${over(d.upl, k.open.limit)}`)}</td>
                                <td className={cls(k.margin.status)}>{isFinite(d.ratio) ? `${d.ratio.toFixed(0)}%` : "—"}{k.margin.status !== "ok" && sub(`${money(k.margin.over)} margin too much`)}</td>
                                <td className={k.margin.toCap > 0 ? "warn" : "faint"}>{k.margin.toCap > 0 ? `+${money(k.margin.toCap)}` : "—"}{k.margin.toCall > 0 && sub(`+${money(k.margin.toCall)} just to cover margin`)}</td>
                                <td className={cls(k.dd.status)}>{d.ddPct ? `${d.ddPct.toFixed(1)}%` : "—"}{k.dd.status !== "ok" && sub(`${money(k.dd.amount)} below the peak`)}</td>
                                <td className={`txt ${cls(k.adds.status)}`} style={{ fontSize: 11 }}>{k.adds.count ? <button className="btn ghost" style={{ padding: "0 6px", fontSize: 11 }} onClick={() => toggleDay(dk)}>{k.adds.count} trade{k.adds.count === 1 ? "" : "s"} {isOpen ? "▾" : "▸"}</button> : "—"}</td>
                                <td className={cls(k.excess.status)}>{signed(d.excess)}{k.excess.deposit ? sub(`deposit ${money(k.excess.deposit)}`) : null}</td>
                                <td className="txt"><span className={STATUS_PILL[d.level][0]}>{levelTxt[d.level]}</span></td>
                                <td className={`txt ${cls(d.level)}`} style={{ fontSize: 11, minWidth: 220 }}>{d.todo || "—"}</td>
                              </tr>
                              {isOpen && (
                                <tr>
                                  <td />
                                  <td className="txt" colSpan={12} style={{ fontSize: 11, padding: "6px 8px 10px" }}>
                                    {k.adds.count > 0 && (
                                      <div style={{ marginBottom: 6 }}>
                                        <b>Added to a losing position</b>
                                        {addsText(k.adds.list).map((t, i) => <div key={i} className={cls(k.adds.status)}>{t}</div>)}
                                      </div>
                                    )}
                                    <b>What the rules said</b>
                                    {d.flags.length ? d.flags.map((f, i) => <div key={i} className={f.level === "cut" ? "bad" : "warn"}>{f.text}</div>) : <div className="ok">Nothing — within every rule</div>}
                                  </td>
                                </tr>
                              )}
                              </React.Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div className="faint" style={{ fontSize: 11, marginTop: 4 }}>{flagged.length} of {rp.days.length} closes had a warning. Trading P/L leaves out deposits and withdrawals. Change the account's limits to see when other thresholds would have fired.</div>
                  </div>
                );
              })()}
            </div>
          );
        })}
        {others.length > 0 && <div className="faint" style={{ fontSize: 11 }}>{others.map((a) => a.name).join(", ")}: no broker statements, so no guardrails yet.</div>}
      </div>
    </section>
  );
}

function ScenarioTab({ pf, settings, setSettings, view, fills, setScen, setMark }) {
  const S = settings.scenario, L = settings.limits;
  const brokers = settings.brokers.filter((b) => view === "all" || b.id === view);
  const setMove = (key, patch) => setScen({ moves: { ...S.moves, [key]: { ...(S.moves[key] || { v: S.defV, unit: S.defUnit }), ...patch } } });
  const applyAll = () => {
    const moves = { ...S.moves };
    settings.brokers.forEach((b) => Object.keys(b.products || {}).forEach((p) => { moves[`${b.id}|${p}`] = { v: S.defV, unit: S.defUnit }; }));
    setScen({ moves });
  };
  // A capacity number is only meaningful once the product has a price and a margin.
  // Which instruments are on the table. Untouched, it follows what you hold; once you
  // pick, it is exactly what you picked — including nothing.
  // What is left of today's allowance: the limit, less whatever today has already lost.
  // Same fallback as the warnings: the combined limit, or this account's own.
  const dayCap = pf.dailyCap ?? scoped?.dailyCap ?? null;
  const dayLoss = pf.dailyCap !== null ? pf.total.todayPnl : (scoped ? scoped.realizedToday + scoped.upnl : 0);
  const dailyLeft = dayCap > 0 ? Math.max(0, dayCap - Math.max(0, -dayLoss)) : Infinity;
  const picked = Array.isArray(S.pick) ? S.pick : null;
  const isOn = (line) => (picked ? picked.includes(line.key) : !!line.pos);
  const toggle = (line, lines) => {
    const now = picked || lines.filter((l) => l.pos).map((l) => l.key);
    setScen({ pick: now.includes(line.key) ? now.filter((k) => k !== line.key) : [...now, line.key] });
  };
  const cap = (l, x) => (x === null ? (l.reason === "margin" ? "Set margin" : "Set price")
    : !isFinite(x) ? "No limit" : x <= 0 ? "0" : qty(x));
  /*
   * Where the order leaves you.
   *
   * Capacity is an ORDER SIZE, counted from the position you already hold, so on a long 5 the
   * sell figure spends its first 5 lots unwinding and only then builds a short: "Can sell 12"
   * is an order for 12 that leaves you short 7, not short 12. Read as a position it overstates
   * the trade by twice what you hold, which is the one way this column can be misread, so the
   * row says the answer rather than leaving it to be worked out.
   */
  const landsOn = (l, x, dir) => {
    if (x === null || !isFinite(x) || x <= 0) return null;
    const net = +(l.effPos + dir * x).toFixed(2);
    return net > 0 ? `Long ${qty(net)}` : net < 0 ? `Short ${qty(-net)}` : "Flat";
  };
  /*
   * Which products are a leg of a spread.
   *
   * The row's own Scenario P&L stays as it is — it is the right number for margin, which is
   * what this table is for. But read alone it says a hedged leg can lose $1,222, so the row
   * says which spread it belongs to and sends the trader to the figure that accounts for the
   * other leg.
   */
  /*
   * Hand-paired spreads are retired: TT books spreads as spread trades and the statements pair
   * Orient's legs by exchange order id, so the Spreads panel that paired legs by hand is no longer
   * shown and its saved pairs (still in settings, untouched) no longer label these rows.
   */
  const legOf = {};

  return (
    <>
      <section className="panel">
        <div className="ph"><h2>Scenario settings</h2><span className="faint" style={{ fontSize: 11 }}>Every position is moved against you by its product's move</span></div>
        <div className="pb">
          <div className="fg" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", alignItems: "end" }}>
            <F label="Size capacity to stay above">
              <select className="in" value={S.target} onChange={(e) => setScen({ target: e.target.value })}>
                <option value="min">Your minimum ({L.minRatio}%)</option>
                <option value="call">Broker margin call</option>
                <option value="stop">Broker stop-out</option>
              </select>
            </F>
            <F label="Default move">
              <div style={{ display: "flex", gap: 6 }}>
                <input className="in" type="number" step="0.1" value={S.defV} onChange={(e) => setScen({ defV: e.target.value })} />
                <select className="in" style={{ width: 80 }} value={S.defUnit} onChange={(e) => setScen({ defUnit: e.target.value })}><option value="%">%</option><option value="pts">pts</option></select>
              </div>
            </F>
            <button className="btn" onClick={applyAll}>Apply to all products</button>
          </div>
        </div>
      </section>

      {brokers.map((b) => {
        const { acc, target, res, st, minMove, callMove, stopMove, optionsOn } = scenarioFor(pf, settings, b);
        const verdict = !isFinite(res.ratio) ? ["dim", "No open positions. Capacity shows what you could put on under this scenario."]
          : res.ratio <= acc.stopR ? ["bad", "This scenario takes the account to stop-out. Positions would be liquidated."]
          : res.ratio <= acc.callR ? ["bad", "This scenario triggers a margin call. Reduce positions or add funds."]
          : res.ratio < pf.minR ? ["warn", `Survives, but falls below your ${L.minRatio}% minimum. No room to add risk.`]
          : ["ok", "Survives this scenario above your minimum."];
        return (
          <section className="panel" key={b.id} style={{ marginTop: 12, borderTop: `3px solid var(--${verdict[0] === "dim" ? "line2" : verdict[0]})` }}>
            <div className="ph"><h2>{b.name}<span className="dim">{basis(b)}</span></h2>
              {res.lines.some((l) => l.planned)
                ? <span className="warn" style={{ fontSize: 12, fontWeight: 600 }}>
                    Includes a trade you haven't put on — clear the lots to see the account as it stands
                  </span>
                : <span className={verdict[0]} style={{ fontSize: 12, fontWeight: 600 }}>{verdict[1]}</span>}
            </div>
            <div className="strip">
              <div className="kpi"><label>TNE now → after</label><b>{money(acc.TNE)} <span className="faint">→</span> <span className={res.loss || res.drift ? "bad" : ""}>{money(res.TNE)}</span></b>
                {res.drift !== 0 && <span className="faint" style={{ fontSize: 11 }}>via {money(res.startTNE)} once your limits fill</span>}</div>
              {/*
                * Only when a fill price has been named. A limit away from the market costs the
                * position you already hold whatever the market travels to reach it, and that is
                * gone before the scenario starts — so it is its own number, not folded into one.
                */}
              {res.drift !== 0 && (
                <div className="kpi"><label>Getting to your fills</label><b className={res.drift < 0 ? "bad" : "ok"}>{signed(res.drift)}</b>
                  <span className="faint" style={{ fontSize: 11 }}>{res.drift < 0 ? "on what you already hold, before the scenario" : "the market pays you on the way in"}</span></div>
              )}
              <div className="kpi"><label>TNE / IM now → after</label><b><span className={statusOf(acc.ratio, acc, pf.minR).cls}>{ratioTxt(acc.ratio)}</span> <span className="faint">→</span> <span className={st.cls}>{ratioTxt(res.ratio)}</span></b></div>
              <div className="kpi"><label>Initial margin after</label><b>{money(res.IM)}</b></div>
              <div className="kpi"><label>Margin call ({b.callRatio}%) if all move</label><b className={callMove !== null && isFinite(callMove) && callMove < 10 ? "bad" : ""}>{moveTxt(callMove)}</b></div>
              <div className="kpi"><label>Stop-out ({b.stopRatio}%) if all move</label><b>{moveTxt(stopMove)}</b></div>
              <div className="kpi"><label>Max risk per trade</label><b>{acc.riskCap > 0 ? money(acc.riskCap) : "—"}</b>
                <span className="faint" style={{ fontSize: 11 }}>{L.maxRiskPct}% of {b.name} capital</span></div>
              <div className="kpi"><label>Daily loss limit</label><b>{dayCap > 0 ? money(dayCap) : "—"}</b>
                <span className="faint" style={{ fontSize: 11 }}>{L.dailyLossPct}% of all capital{pf.total.todayPnl < 0 ? ` · ${money(-pf.total.todayPnl)} used today` : ""}</span></div>
            </div>
            {res.lines.length === 0 ? <div className="empty">{b.name} has no products yet. Upload its fills, or add products under Settings → {b.name}, and each will get its own row here.</div> : <>
            <div className="chips">
              <span className="chips-label">Instruments</span>
              {res.lines.map((l) => (
                <button key={l.key} type="button" className={`chip ${isOn(l) ? "on" : ""}`}
                  aria-pressed={isOn(l)} onClick={() => toggle(l, res.lines)}>
                  {l.product}{l.pos ? <span className="chip-tag">open</span> : null}
                </button>
              ))}
              <span className="chips-gap" />
              <button type="button" className="btn ghost" onClick={() => setScen({ pick: res.lines.map((l) => l.key) })}>All</button>
              <button type="button" className="btn ghost" onClick={() => setScen({ pick: res.lines.filter((l) => l.pos).map((l) => l.key) })}>Only open</button>
              <button type="button" className="btn ghost" onClick={() => setScen({ pick: [] })}>None</button>
              {res.lines.some((l) => settings.marks[l.key]?.dir || settings.marks[l.key]?.lots || settings.marks[l.key]?.at) && (
                <button type="button" className="btn ghost red"
                  title="Forget every direction and lot count typed on this account"
                  onClick={() => res.lines.forEach((l) => { setMark(l.key, "dir", ""); setMark(l.key, "lots", ""); setMark(l.key, "at", ""); })}>
                  Clear plans
                </button>
              )}
            </div>
            {!res.lines.some(isOn) ? (
              <div className="empty">
                {picked ? "Nothing picked." : `${b.name} is flat.`}{" "}
                Choose the instruments you're thinking of trading{picked ? "" : ", or press All"}.
              </div>
            ) : <>
            <div className="tw">
              <table>
                <thead><tr>
                  <th className="txt">Product</th><th>Position</th><th>Current price</th><th>Move against you</th><th title="Where the price ends up after the move. Flat products show it both ways: if you bought / if you sold.">Stressed price</th><th>Scenario P&L</th><th>Margin after</th>
                  <th>Can buy</th><th>Can sell</th><th className="txt">Status</th>
                </tr></thead>
                <tbody>
                  {res.lines.filter(isOn).map((l) => {
                    const mv = S.moves[l.key] || { v: S.defV, unit: S.defUnit };
                    /*
                     * What this row actually costs to carry out, against the trader's own limits.
                     *
                     * The scenario loss, plus whatever the market has to travel for a named limit
                     * to fill — because that trip is spent on THIS product, on lots already held,
                     * before the scenario begins. Judging the plan on the stress alone let a
                     * scale-in read "within limit" when reaching the fill had already breached it.
                     */
                    const trip = Math.max(0, -(l.drift || 0));
                    const cost = l.loss + trip;
                    const costTxt = trip > 0 ? `${money(cost)} (${money(trip)} to reach ${px(l.fill)}, then ${money(l.loss)})` : money(cost);
                    const status = l.reason === "price" ? ["warn", "Enter a price"]
                      : l.reason === "margin" ? ["warn", "Set margin per lot"]
                      : l.cut > 0 ? ["bad", `Too big: cut ${qty(l.cut)} lots`]
                      : (l.canBuy !== null && l.canBuy <= 0 && l.canSell <= 0) ? ["bad", "No room"]
                      /*
                       * The planned checks come BEFORE "within limit".
                       *
                       * They used to sit after it, which was harmless while a plan could only
                       * exist on a flat product. Now that lots can be added to an open one, a
                       * held position would swallow every one of them — the row would read
                       * "Within limit" in green while the lots being considered blew through the
                       * per-trade limit. The quiet green was the dangerous part.
                       */
                      : l.planned && acc.riskCap > 0 && cost > acc.riskCap && cost > dailyLeft
                        ? ["bad", `Risks ${costTxt} — over your ${money(acc.riskCap)} per-trade limit and past ${money(dailyLeft)} left today`]
                      : l.planned && acc.riskCap > 0 && cost > acc.riskCap
                        ? ["bad", `Risks ${costTxt} — over your ${money(acc.riskCap)} per-trade limit`]
                      : l.planned && cost > dailyLeft
                        ? ["bad", `Risks ${costTxt} — only ${money(dailyLeft)} left under today's limit`]
                      : l.planned ? ["warn", l.pos
                          // With a position behind it, the total on its own reads like something
                          // already held. Say what is being added and where it lands.
                          ? `${l.adding > 0 ? "Buying" : "Selling"} ${qty(Math.abs(l.adding))}${l.fill !== null ? ` at ${px(l.fill)}` : ""} → ${l.effPos === 0 ? "flat" : `${l.effPos > 0 ? "long" : "short"} ${qty(Math.abs(l.effPos))}`}`
                          : `Planned: ${l.effPos > 0 ? "buy" : "sell"} ${qty(Math.abs(l.effPos))}`]
                      : l.pos ? ["ok", "Within limit"]
                      : l.dir ? ["dim", l.dir > 0 ? "Flat · sizing a buy" : "Flat · sizing a sell"]
                      : ["dim", "Flat"];
                    return (
                      <tr key={l.key}>
                        <td className="txt"><b>{l.product}</b>
                          {legOf[l.key] && l.pos ? (
                            // Naming the OTHER leg, not the spread — the spread's name is this
                            // product plus the one the trader is looking for.
                            <span className="faint" style={{ marginLeft: 6, fontSize: 10, fontWeight: 400 }}
                              title={`This row is the right figure for ${b.name}'s margin: the other leg sits in a different account and no broker will net the two. See Spreads above for what the trade itself can cost.`}>
                              hedged by {legOf[l.key].legs.filter((x) => legKey(x) !== l.key).map((x) => `${x.product} in ${settings.brokers.find((y) => y.id === x.broker)?.name || x.broker}`).join(", ")}
                            </span>
                          ) : null}
                        </td>
                        {/*
                          * The planner sits BESIDE an open position rather than instead of it.
                          * Scaling into a trade you are already in is the ordinary case, and
                          * hiding the control there left the tool able to say how many lots you
                          * could add but never what adding them would do.
                          */}
                        <td>
                          <span style={{ display: "inline-flex", gap: 4, alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap" }}>
                            {!!l.pos && <><Side s={l.pos > 0 ? "Long" : "Short"} /> {qty(Math.abs(l.pos))}</>}
                            <select className="cell" style={{ width: l.pos ? 96 : 86, textAlign: "left" }}
                              value={settings.marks[l.key]?.dir || ""}
                              onChange={(e) => setMark(l.key, "dir", e.target.value)}
                              aria-label={l.pos ? `Trade you're considering on top of your ${l.product} position` : `Direction you're considering for ${l.product}`}
                              title={l.pos ? "Lots you're thinking of trading on top of this position." : "Flat. Pick the side you're thinking of trading."}>
                              {/* Named from where the trader stands: on a long, "sell" reduces. */}
                              <option value="">{l.pos ? "As it is" : "Either way"}</option>
                              <option value="long">{l.pos > 0 ? "Buy more" : l.pos < 0 ? "Buy back" : "If long"}</option>
                              <option value="short">{l.pos > 0 ? "Sell" : l.pos < 0 ? "Sell more" : "If short"}</option>
                            </select>
                            {/* Lots and the price they go on at read as one instruction, so they
                                stay on one line together rather than wrapping apart. */}
                            {settings.marks[l.key]?.dir && <span style={{ display: "inline-flex", gap: 4 }}>
                              <input className={`cell ${l.planned ? "planning" : ""}`} style={{ width: 52 }} type="number" min="0" step="any"
                                placeholder="lots" value={settings.marks[l.key]?.lots ?? ""}
                                onChange={(e) => setMark(l.key, "lots", e.target.value)}
                                aria-label={`Lots you're considering for ${l.product}`}
                                title="Lots you're thinking of trading. Leave the price beside this blank to trade at the market." />
                            {/*
                              * The price those lots go on at. Blank means at the market, which is
                              * what this did before and is still the right default. Filling it in
                              * says "my limit is here", and the scenario then stresses from there
                              * and charges the account what the market costs to reach it.
                              */}
                            {l.planned && (
                              <input className={`cell ${l.fill !== null ? "planning" : ""}`} style={{ width: 70 }} type="number" step="any"
                                placeholder={`at ${l.pos ? px(l.mark) : "price"}`} value={settings.marks[l.key]?.at ?? ""}
                                onChange={(e) => setMark(l.key, "at", e.target.value)}
                                aria-label={`Price you'd trade those lots at for ${l.product}`}
                                title="The price you'd get filled at. Leave it blank for the market. A limit away from the market only fills once the market comes to it, so naming one prices the whole row from there and charges you the trip." />
                            )}
                            </span>}
                          </span>
                          {l.avgAfter !== null && l.pos !== 0 && (
                            <div className="faint" style={{ fontSize: 10, marginTop: 2 }}
                              title={`${qty(Math.abs(l.pos))} at ${px(l.avg)} plus ${qty(Math.abs(l.adding))} at ${px(l.fill)}`}>
                              breakeven {px(l.avgAfter)} on {qty(Math.abs(l.effPos))}
                            </div>
                          )}
                        </td>
                        <td>{l.pos
                          ? (l.fill !== null
                              // Struck through, not replaced: the trader needs to see that the row
                              // is no longer being stressed from the live price, and from what.
                              ? <span title={`Stressed from your ${px(l.fill)} fill, not the live ${px(l.mark)}`}>
                                  <span className="faint" style={{ textDecoration: "line-through" }}>{px(l.mark)}</span>{" "}
                                  <b>{px(l.fill)}</b>
                                </span>
                              : px(l.mark))
                          : <input className="cell" type="number" step="0.01" placeholder="Price" value={settings.marks[l.key]?.price ?? ""} onChange={(e) => setMark(l.key, "price", e.target.value)} aria-label={`Reference price ${l.product}`} />}</td>
                        <td>
                          <span style={{ display: "inline-flex", gap: 4 }}>
                            <input className="cell" style={{ width: 64 }} type="number" step="0.1" value={mv.v} onChange={(e) => setMove(l.key, { v: e.target.value })} aria-label={`Move ${l.product}`} />
                            <select className="cell" style={{ width: 58, textAlign: "left" }} value={mv.unit} onChange={(e) => setMove(l.key, { unit: e.target.value })} aria-label={`Unit ${l.product}`}><option value="%">%</option><option value="pts">pts</option></select>
                          </span>
                        </td>
                        <td className="dim">
                          {l.stressed !== null ? px(l.stressed)
                            : l.stressedIfLong !== null
                              ? <span title={`If you bought it: ${px(l.stressedIfLong)}. If you sold it: ${px(l.stressedIfShort)}.`}>
                                  {px(l.stressedIfLong)}<span className="faint"> / </span>{px(l.stressedIfShort)}
                                </span>
                              : "—"}
                        </td>
                        <td className={l.loss ? "bad" : "faint"}>{l.effPos ? money(-l.loss) : "—"}</td>
                        <td>{l.effPos ? money(l.im) : <span className="faint">—</span>}</td>
                        <td className={`${l.canBuy === null ? "warn" : l.canBuy <= 0 ? "bad" : "ok"}${!l.pos && l.dir < 0 ? " faded" : ""}`}>
                          <b>{cap(l, l.canBuy)}</b>{landsOn(l, l.canBuy, 1) && <span className="lands">{landsOn(l, l.canBuy, 1)}</span>}
                        </td>
                        <td className={`${l.canSell === null ? "warn" : l.canSell <= 0 ? "bad" : "ok"}${!l.pos && l.dir > 0 ? " faded" : ""}`}>
                          <b>{cap(l, l.canSell)}</b>{landsOn(l, l.canSell, -1) && <span className="lands">{landsOn(l, l.canSell, -1)}</span>}
                        </td>
                        <td className="txt"><span className={`pill ${status[0]}`}><span className={status[0]}>{status[1]}</span></span></td>
                      </tr>
                    );
                  })}
                  <tr className="total"><td className="txt">Account</td><td colSpan={4}></td>
                    <td className={res.loss ? "bad" : ""} title="Every row's loss added up: lots x contract size x the price distance of its move">{money(-res.loss)}</td>
                    <td title="Every row's margin added up, worked out at the stressed price on a leverage account">{money(res.IM)}</td>
                    <td colSpan={3} className="txt dim">Lots you can add and still stay above {ratioTxt(target)} after the scenario</td></tr>
                </tbody>
              </table>
            </div>
            {optionsOn.length > 0 && (
              <div className="pb" style={{ fontSize: 11, paddingBottom: 0 }}>
                <div className="warn" style={{ background: "var(--warn-soft)", border: "1px solid #E8CD99", borderRadius: 3, padding: "7px 9px", lineHeight: 1.5 }}>
                  <b>{optionsOn.length === 1 ? "An option is" : `${optionsOn.length} options are`} not stressed here:</b>{" "}
                  {optionsOn.map((o) => o.product).join(", ")}.{" "}
                  An option's premium doesn't move with the underlying one for one, so moving it like a
                  future would be badly wrong — a long call can lose ten times what that arithmetic
                  suggests. Its risk is not in the figures above. Positions, margin and realized P&L
                  are unaffected; only this stress leaves it out.
                </div>
              </div>
            )}
            {res.lines.some((l) => l.effPos) && (
              <div className="pb faint" style={{ fontSize: 11 }}>
                <b className="dim">What stops you first.</b>{" "}
                {(() => {
                  const steps = [
                    [minMove, `your own ${L.minRatio}% minimum`],
                    [callMove, `${b.name}'s margin call at ${b.callRatio}%`],
                    [stopMove, `stop-out at ${b.stopRatio}%`],
                  ].filter(([m]) => typeof m === "number" && !Number.isNaN(m) && isFinite(m));
                  if (!steps.length) return `Nothing on this account is reachable within a 100% move. Your ${money(acc.riskCap)} per-trade and ${money(pf.dailyCap ?? acc.dailyCap)} daily limits still cap the size.`;
                  return <>
                    {steps.map(([m, what], i) => (
                      <span key={what}>{i ? ", then " : "Moving against you, "}<b className={i === 0 ? "warn" : ""}>{m.toFixed(1)}%</b> hits {what}</span>
                    ))}
                    . Size is capped before any of that by your {money(acc.riskCap)} per-trade limit and {money(pf.dailyCap ?? acc.dailyCap)} daily limit — whichever bites first is the one that stops you.
                  </>;
                })()}
              </div>
            )}
            {res.lines.some((l) => l.pos && !isOn(l)) && (
              <div className="pb warn" style={{ fontSize: 11 }}>
                The Account row also covers {res.lines.filter((l) => l.pos && !isOn(l)).length} open position
                {res.lines.filter((l) => l.pos && !isOn(l)).length === 1 ? "" : "s"} the chips are hiding
                ({res.lines.filter((l) => l.pos && !isOn(l)).map((l) => l.product).join(", ")}).
                A position you hold counts whether or not it's shown.
              </div>
            )}
            {res.lines.some((l) => l.planned) && isFinite(dailyLeft) && (
              <div className={`pb ${res.loss + Math.max(0, -res.drift) > dailyLeft ? "bad" : "faint"}`} style={{ fontSize: 11 }}>
                {(() => {
                  // The whole cost from today: reaching the fills, then the scenario on top.
                  // Counting only the scenario let a scale-in plan read as affordable when the
                  // trip to the limit had already spent the day's allowance.
                  const trip = Math.max(0, -res.drift);
                  const all = res.loss + trip;
                  const how = trip > 0 ? `${money(trip)} getting to your fills and ${money(res.loss)} in the scenario` : `${money(res.loss)} in the scenario`;
                  return all > dailyLeft
                    ? `This plan costs ${money(all)} — ${how} — past the ${money(dailyLeft)} left under today's ${money(pf.dailyCap ?? acc.dailyCap)} daily limit.`
                    : `This plan costs ${money(all)} — ${how} — within the ${money(dailyLeft)} left under today's ${money(pf.dailyCap ?? acc.dailyCap)} daily limit.`;
                })()}
              </div>
            )}</>}</>}
          </section>
        );
      })}
      <p className="faint" style={{ fontSize: 11, margin: "10px 2px" }}>
        Can buy / Can sell = the most lots you can trade in that product, on top of what you hold, so that after every position moves against you by its scenario move the account stays above the chosen level. It is an order size, not a position: selling out of a long spends its first lots unwinding, so the line underneath says which position the order would leave you holding.
        Selling a long (or buying back a short) reduces risk first. Leverage accounts recalculate margin at the stressed price.
      </p>
    </>
  );
}

// ---------- fills ----------
function FillsTab({ settings, setSettings, view, fills, addFills, reloadFills, setBroker }) {
  const ask = useConfirm();
  const brokers = settings.brokers;
  const [target, setTarget] = useState(view !== "all" ? view : brokers[0]?.id);
  const [csv, setCsv] = useState(null);
  const [map, setMap] = useState({});
  const [dateFormat, setDateFormat] = useState("auto");
  const [savedLayout, setSavedLayout] = useState(false);
  /*
   * Column help, off by default and never automatic.
   *
   * Ticking it sends the column headers and three sample rows to our own server, which asks
   * Claude which column is which. It never sends the book and it never lets a model touch a
   * number — the fills are parsed here afterwards, the same way they always were.
   */
  const [aiHelp, setAiHelp] = useState(false);
  const [aiState, setAiState] = useState(null);   // null | "asking" | {notes, confidence, dropped} | ["bad", msg]
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [paste, setPaste] = useState(null);   // null = not pasting; string = the pasted text
  const [includeManual, setIncludeManual] = useState(false);
  const [split, setSplit] = useState(true);
  const [spreadMode, setSpreadMode] = useState("spread");
  const [applySizes, setApplySizes] = useState(true);
  const [importCash, setImportCash] = useState(true);
  const [filter, setFilter] = useState({ broker: view !== "all" ? view : "", product: "", side: "", from: "", to: "" });
  const [openLegs, setOpenLegs] = useState(null);   // order_id whose legs are shown
  const [limit, setLimit] = useState(200);
  const fileRef = useRef();
  const tb = brokers.find((b) => b.id === target);
  const bname = (id) => brokers.find((b) => b.id === id)?.name || id;

  const applyLayout = (headers, brokerId, mt5 = 0) => {
    const b = brokers.find((x) => x.id === brokerId);
    const { map, usedSaved } = mappingFor(headers, b?.csv?.map, mt5);
    setMap(map);
    setDateFormat(usedSaved ? (b.csv.dateFormat || "auto") : "auto");
    setSavedLayout(usedSaved);
  };
  /*
   * Ask the server to propose a mapping.
   *
   * Proposes — it does not import. The selects below are filled in and the trader looks at
   * them before anything is read, which is the point: a wrong guess costs a click rather
   * than a wrong margin figure.
   */
  const askForMapping = async (headers, rows) => {
    setAiState("asking");
    try {
      // Three rows. Enough to tell a price from a quantity; nothing like a position history.
      const samples = rows.slice(0, 3).map((r) => headers.map((h) => r[h]));
      const res = await fetch("/api/parse-statement", {
        method: "POST", headers: await authHeader(), body: JSON.stringify({ headers, samples }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Could not work out the columns.");
      if (!body.map || !Object.keys(body.map).length) throw new Error("Nothing recognisable came back. Map the columns by hand.");
      setMap(body.map);
      setDateFormat(body.dateFormat || "auto");
      setSavedLayout(false);
      setAiState({ notes: body.notes, confidence: body.confidence, dropped: body.dropped });
    } catch (e) {
      // Never fatal. The manual mapping below is untouched and still works.
      setAiState(["bad", e.message]);
    }
  };

  const load = async (file) => {
    if (!file) return;
    setResult(null);
    setAiState(null);
    try {
      const { headers, rows, layout, mt5 } = await parseCsvFile(file);
      setCsv({ name: file.name, headers, rows, layout, mt5 });
      applyLayout(headers, target, mt5);
      // Only when asked, and only when the regexes have not already found a saved layout.
      if (aiHelp) await askForMapping(headers, rows);
    }
    catch (err) {
      // A redirected MT5 report is not a failure to read the file: the file is fine and
      // there is a better door for it. Saying "couldn't read it" would send somebody
      // looking for a problem with their export.
      setResult([err.code === "MT5_REPORT" ? "warn" : "bad",
                 err.code === "MT5_REPORT" ? err.message : `Couldn't read the file: ${err.message}`]);
    }
  };
  // Rows pasted from the TT Fills grid go through exactly the same reader as a file.
  const loadPasted = () => {
    setResult(null);
    try {
      const { headers, rows } = parsePastedText(paste);
      setCsv({ name: `${rows.length} pasted row${rows.length === 1 ? "" : "s"}`, headers, rows });
      applyLayout(headers, target);
      setPaste(null);
      if (aiHelp) askForMapping(headers, rows);
    } catch (err) { setResult(["bad", `Couldn't read those rows: ${err.message}`]); }
  };
  const reset = () => { setCsv(null); setAiState(null); setIncludeManual(false); setSplit(true); setApplySizes(true); setSpreadMode("spread"); setImportCash(true); if (fileRef.current) fileRef.current.value = ""; };
  const resolveBroker = (raw) => { const v = raw.toLowerCase(); return brokers.find((b) => b.id.toLowerCase() === v || b.name.toLowerCase() === v)?.id || null; };
  // A file holding several broker accounts (e.g. two MT5 logins) is split into separate portal accounts,
  // because each account has its own margin level.
  const acctVals = useMemo(() => (csv && map.account && !map.broker ? [...new Set(csv.rows.map((r) => String(r[map.account] ?? "").trim()).filter(Boolean))] : []), [csv, map]);
  const splitting = split && acctVals.length > 1;
  const effMap = splitting ? { ...map, broker: map.account } : map;
  const parsed = useMemo(() => {
    if (!csv || !tb) return null;
    const p = rowsToFills(csv.rows, effMap, { dateFormat, defaultBroker: tb.id, resolveBroker, spreadMode });
    const c = classifyFills(p.fills, fills);
    return { ...p, rows: c.rows, counts: c.counts, sizes: estimateSizes(p.fills) };
  }, [csv, map, dateFormat, fills, target, splitting, spreadMode]);
  const sizeRows = parsed ? Object.entries(parsed.sizes).map(([k, v]) => {
    const [bid, prod] = k.split("|");
    const cur = brokers.find((b) => b.id === bid)?.products?.[prod]?.size;
    return { bid, prod, size: v.size, samples: v.samples, cur, differs: cur !== undefined && Math.abs(n(cur) - v.size) / v.size > 0.02 };
  }) : [];
  const toImport = parsed ? parsed.rows.filter((r) => r.status === "new" || (includeManual && r.status === "manual")) : [];

  /*
   * Fills already stored, but which this file can now say more about.
   *
   * Without this the repair is unreachable. A file imported before the app could recover MT5
   * position tickets left every row without one; re-importing it classifies all of them as
   * duplicates, so there is nothing to import and the button is disabled — the trader is told
   * their file holds nothing new while the thing they came to fix goes untouched. The only way
   * through was to delete the lot and start again.
   *
   * Strictly additive: a stored fill that already has a ticket is left alone.
   */
  const storedByRef = useMemo(() => {
    const m = new Map();
    for (const f of fills) m.set(`${f.broker || "default"}|${f.ref}`, f);
    return m;
  }, [fills]);
  const toRepair = parsed
    ? parsed.rows.filter((r) => {
        if (r.status !== "stored" || !r.position) return false;
        /*
         * DIFFERENT, not merely missing.
         *
         * An older import could store a ticket that is wrong rather than absent — a saved
         * column layout aimed `position` at MT5's Comment field, so closes arrived carrying
         * the word "CLOSE". Repairing only blank tickets would leave exactly the rows that
         * need it most, because they do not look empty.
         */
        return storedByRef.get(`${r.broker || "default"}|${r.ref}`)?.position !== r.position;
      })
    : [];
  // Deposits/withdrawals found in the file that aren't in the ledger yet (same account, amount, type and minute)
  const cashKey = (c) => `${c.broker}|${c.type}|${(+c.amount).toFixed(2)}|${String(c.ts).slice(0, 16)}`;
  const cashNew = parsed ? (() => { const have = new Set((settings.cash || []).map(cashKey)); return parsed.cash.filter((c) => !have.has(cashKey(c))); })() : [];
  const missingReq = FIELDS.filter((x) => x.required && !map[x.key]);

  const doImport = async () => {
    setBusy(true);
    try {
      const payload = [...toImport, ...toRepair].map(({ key, status, matchTs, _profit, ...f }) => f);
      const ids = new Set(brokers.map((b) => b.id));
      const newIds = [...new Set(payload.map((f) => f.broker))].filter((id) => !ids.has(id));
      setSettings((st) => {
        const add = newIds.map((id) => ({ method: tb.method, leverage: tb.leverage, callRatio: tb.callRatio, stopRatio: tb.stopRatio, match: tb.match, capital: 0, id, name: id, products: {} }));
        const all = [...st.brokers, ...add].map((b) => {
          const prods = { ...b.products };
          // Legs are stored for reference only, so they don't get a product of their own.
          payload.filter((f) => f.broker === b.id && !f.is_leg).forEach((f) => {
            const est = parsed.sizes[`${b.id}|${f.product}`]?.size;
            if (!prods[f.product]) {
              // Spreads: start from the margin of the matching house product (BZ_CL, HO_CL, CL_CL) if the broker has it.
              const code = /inter-?product/i.test(f.product) && /BZ/.test(f.product) ? "BZ_CL" : /crack/i.test(f.product) ? "HO_CL" : /calendar/i.test(f.product) && /^CL/.test(f.product) ? "CL_CL" : null;
              const ref = code && b.products?.[code];
              prods[f.product] = { size: est || (b.method === "leverage" ? 100 : 1000), margin: ref ? n(ref.margin) : 0, lev: "",
                note: est ? "Size from broker P&L" : ref ? `Margin copied from ${code}. Confirm with the broker.` : "" };
            }
            else if (applySizes && est && Math.abs(n(prods[f.product].size) - est) / est > 0.02) prods[f.product] = { ...prods[f.product], size: est, note: "Size from broker P&L" };
          });
          return { ...b, products: prods };
        });
        return { ...st, brokers: all };
      });
      const newCash = importCash ? cashNew : [];
      if (newCash.length) setSettings((st) => ({ ...st, cash: [...(st.cash || []), ...newCash.map((c) => ({ ...c, id: crypto.randomUUID(), source: "csv" }))] }));
      const { added, updated } = payload.length ? await addFills(payload) : { added: 0, updated: 0 };
      setBroker(tb.id, "csv", { map, dateFormat });
      // A repaired row is neither new nor skipped; counting it as skipped would report a
      // duplicate where something was actually put right.
      const skipped = Math.max(0, parsed.rows.length - added - updated);
      setResult(["ok", `${newCash.length ? `Added ${newCash.length} deposit/withdrawal${newCash.length === 1 ? "" : "s"} to Funds · ` : ""}Imported ${added} new fill${added === 1 ? "" : "s"}${updated ? ` · updated ${updated} existing fill${updated === 1 ? "" : "s"} with position tickets` : ""} to ${newIds.length || splitting ? acctVals.join(" & ") : tb.name}${newIds.length ? ` · created ${newIds.length} account${newIds.length === 1 ? "" : "s"} — record their deposits in Funds` : ""}${skipped ? ` · ${skipped} duplicate${skipped === 1 ? "" : "s"} skipped` : ""}${parsed.nonTrade ? ` · ${parsed.nonTrade} non-trade rows ignored` : ""}${parsed.errors.length ? ` · ${parsed.errors.length} unreadable rows` : ""}`]);
      reset();
    } catch (e) { setResult(["bad", `Import failed: ${e.message}`]); }
    setBusy(false);
  };
  const download = saveCsv;


  // Dates are compared on the local calendar day, so "from 10 Sep to 10 Sep" keeps that whole day.
  const dayOf = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  // Legs hang under their spread rather than listing separately.
  const legsByOrder = {};
  fills.forEach((f) => { if (f.is_leg && f.order_id) (legsByOrder[`${f.broker}|${f.order_id}`] ||= []).push(f); });
  const shown = fills.filter((x) =>
    !x.is_leg &&
    (!filter.broker || x.broker === filter.broker) &&
    (!filter.product || x.product === filter.product) &&
    (!filter.side || x.side === filter.side) &&
    (!filter.from || dayOf(x.ts) >= filter.from) &&
    (!filter.to || dayOf(x.ts) <= filter.to)
  ).sort((a, b) => new Date(b.ts) - new Date(a.ts));
  const filtered = !!(filter.broker || filter.product || filter.side || filter.from || filter.to);
  // Deleting acts on a whole broker, never on a filtered view, so the button is held back
  // while a narrowing filter is on — otherwise "Delete all" would bin far more than is on screen.
  const narrowed = !!(filter.product || filter.side || filter.from || filter.to);
  const productsInFills = [...new Set(fills.filter((x) => !x.is_leg && (!filter.broker || x.broker === filter.broker)).map((x) => x.product))].sort();
  const previewing = csv && parsed && !missingReq.length;
  const shortRef = (r) => (/^(fp|m):/.test(r) ? "auto" : String(r).split("|")[0]);

  return (
    <div className="grid-fills">
      <section className="panel">
        <div className="ph">
          <h2>Upload fills</h2>
          <div className="actions">
            <button className="btn ghost" onClick={() => download(ORIENT_TEMPLATE_CSV, "orient_fills_template.csv")} title="Orient (TT) fills export layout: spread fill plus its legs under one ID">Orient template</button>
            <button className="btn ghost" onClick={() => download(MT5_TEMPLATE_CSV, "mt5_deals_example.csv")} title="MT5 deals report layout">MT5 example</button>
          </div>
        </div>
        <div className="pb fg">
          <F label="Broker these fills belong to" hint={tb ? `${basis(tb)} · ${matchLabel(tb)}${tb.csv?.map ? " · saved column layout" : ""}` : null}>
            <select className="in" value={target} onChange={(e) => { setTarget(e.target.value); if (csv) applyLayout(csv.headers, e.target.value, csv.mt5); }}>
              {brokers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </F>
          {!csv && paste === null ? (
            <>
              <div className={`drop ${over ? "over" : ""}`} role="button" tabIndex={0}
                onClick={() => fileRef.current?.click()} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && fileRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
                onDrop={(e) => { e.preventDefault(); setOver(false); load(e.dataTransfer.files?.[0]); }}>
                <b>Drop a file here</b> or click to choose<br /><span className="faint" style={{ fontSize: 11 }}>Orient / TT exports or MT5 deal reports · CSV or Excel · duplicates are skipped</span>
              </div>
              <button className="btn ghost" style={{ marginTop: 8, width: "100%" }} onClick={() => setPaste("")}>Or paste rows from the Fills grid</button>
            </>
          ) : !csv ? (
            <>
              <F label="Paste rows" hint="In TT: select the fills, copy, then paste here. No header row needed.">
                <textarea className="in" rows={8} autoFocus value={paste} onChange={(e) => setPaste(e.target.value)}
                  style={{ fontFamily: "var(--num)", fontSize: 11, whiteSpace: "pre", overflowWrap: "normal", overflowX: "auto" }}
                  placeholder={"11Sep26\t11:56:49.536\tCME\tCL Nov26\tB\t1\t95.29\tF\t…"} />
              </F>
              <div className="fg c2" style={{ marginTop: 8 }}>
                <button className="btn" disabled={!paste.trim()} onClick={loadPasted}>Read rows</button>
                <button className="btn ghost" onClick={() => { setPaste(null); setResult(null); }}>Cancel</button>
              </div>
            </>
          ) : (
            <>
              <div><b>{csv.name}</b> <span className="dim">· {csv.rows.length} rows</span>{savedLayout && <span className="ok" style={{ fontSize: 11, marginLeft: 6 }}>Using {tb.name}'s saved layout</span>}</div>

              {/*
                * Said out loud, because it is the difference between agreeing with the
                * customer's statement and not. A hedging account matches each close against
                * the position it closed; recovering those tickets is what makes the P&L here
                * the same number the broker shows.
                */}
              {csv.mt5 > 0 && (
                <div className="ok" style={{ fontSize: 12 }}>
                  MT5 report recognised — position tickets recovered for {csv.mt5} deals, so closed
                  trades are matched per position and will agree with your statement.
                </div>
              )}

              {/*
                * Opt-in, and it says exactly what leaves the desk before it leaves.
                *
                * "Data is sent to a third party" buried in a policy is not consent; the
                * sentence belongs next to the tick box, in the moment somebody decides.
                */}
              <label className="check">
                <input type="checkbox" checked={aiHelp}
                  onChange={(e) => {
                    setAiHelp(e.target.checked);
                    // Ticking it with a file already open runs it now rather than on the next import.
                    if (e.target.checked && csv) askForMapping(csv.headers, csv.rows);
                    if (!e.target.checked) setAiState(null);
                  }} />
                <span>Help AI understand the schema or format<br />
                  <span className="faint">
                    Sends the column headings and three sample rows to Anthropic to work out which
                    column is which. Your fills, prices and positions are not sent, and nothing is
                    imported until you have checked the columns below.
                  </span>
                </span>
              </label>

              {aiState === "asking" && <div className="dim" style={{ fontSize: 12 }}>Reading the columns…</div>}
              {Array.isArray(aiState) && <div className="bad" style={{ fontSize: 12 }}>{aiState[1]} The columns below still work as they always did.</div>}
              {aiState && !Array.isArray(aiState) && aiState !== "asking" && (
                <div className={aiState.confidence === "high" ? "ok" : "warn"} style={{ fontSize: 12 }}>
                  Columns suggested ({aiState.confidence} confidence). Check them before importing.
                  {aiState.notes ? ` ${aiState.notes}` : ""}
                  {/* A dropped column means a suggested heading was not in the file. Said out
                      loud, because it is a reason to read the rest more carefully. */}
                  {aiState.dropped > 0 && ` ${aiState.dropped} suggestion${aiState.dropped === 1 ? " was" : "s were"} discarded for naming a column this file does not have.`}
                </div>
              )}

              <div className="fg c2">
                {FIELDS.map((fd) => (
                  <F key={fd.key} label={fd.label + (fd.required ? "" : " (opt.)")}>
                    <select className="in" style={{ borderColor: fd.required && !map[fd.key] ? "var(--bad)" : undefined }} value={map[fd.key] || ""} onChange={(e) => { setMap((m) => ({ ...m, [fd.key]: e.target.value || undefined })); setSavedLayout(false); }}>
                      <option value="">—</option>{csv.headers.map((h) => <option key={h} value={h}>{h}</option>)}
                    </select>
                  </F>
                ))}
                <F label="Date format"><select className="in" value={dateFormat} onChange={(e) => setDateFormat(e.target.value)}><option value="auto">Auto</option><option value="DMY">DD/MM/YYYY</option><option value="MDY">MM/DD/YYYY</option></select></F>
              </div>
              {map.broker && <small className="dim">Rows use the file's broker column; blank rows go to {tb.name}.</small>}
              {parsed?.spreadOrders > 0 && (
                <F label={`Spread trades found: ${parsed.spreadOrders} orders with a spread fill and its legs`} hint="Legs and spread are the same trade, so only one side is kept. Brokers like Orient margin the spread.">
                  <select className="in" value={spreadMode} onChange={(e) => setSpreadMode(e.target.value)}>
                    <option value="spread">Track the spread fills (recommended)</option>
                    <option value="legs">Track the leg fills instead</option>
                    <option value="all">Keep both (counts each trade twice)</option>
                  </select>
                </F>
              )}
              {acctVals.length > 1 && (
                <label className="check">
                  <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} />
                  <span>Track each account separately ({acctVals.join(", ")})<br /><span className="faint">Each broker account has its own margin level. New accounts copy {tb.name}'s margin method, leverage and levels.</span></span>
                </label>
              )}
              {sizeRows.length > 0 && (
                <div className="preview" style={{ marginTop: 0 }}>
                  <span style={{ gridColumn: "1 / -1", color: "var(--text)", fontWeight: 600 }}>Contract size worked out from the broker's P&L</span>
                  {sizeRows.flatMap((r) => [<span key={`${r.bid}|${r.prod}|n`}>{r.prod}{splitting ? ` · ${r.bid}` : ""}</span>, <span key={`${r.bid}|${r.prod}|v`} className={r.differs ? "warn" : ""}>{r.size.toLocaleString()}{r.differs ? ` (you have ${n(r.cur).toLocaleString()})` : ""}</span>])}
                  {sizeRows.some((r) => r.differs) && (
                    <label className="check" style={{ gridColumn: "1 / -1", marginTop: 4 }}>
                      <input type="checkbox" checked={applySizes} onChange={(e) => setApplySizes(e.target.checked)} />
                      <span>Update the sizes that differ</span>
                    </label>
                  )}
                </div>
              )}
              {cashNew.length > 0 && (
                <label className="check">
                  <input type="checkbox" checked={importCash} onChange={(e) => setImportCash(e.target.checked)} />
                  <span>Also add {cashNew.length} deposit/withdrawal{cashNew.length === 1 ? "" : "s"} found in this report to Funds<br /><span className="faint">{cashNew.slice(0, 3).map((c) => `${c.type === "deposit" ? "+" : "−"}${money(c.amount)} on ${dt(c.ts)}`).join(" · ")}{cashNew.length > 3 ? " …" : ""}</span></span>
                </label>
              )}
              {missingReq.length > 0 ? <div className="bad">Choose a column for: {missingReq.map((x) => x.label).join(", ")}</div> : parsed && (
                <div>
                  <div className="preview" style={{ marginTop: 0 }}>
                    <span>New fills</span><span className="ok">{parsed.counts.new}</span>
                    <span>Already in portal</span><span className="dim">{parsed.counts.stored}</span>
                    <span>Repeated in this file</span><span className="dim">{parsed.counts.fileDup}</span>
                    <span>Match trades recorded manually</span><span className={parsed.counts.manual ? "warn" : "dim"}>{parsed.counts.manual}</span>
                    {parsed.nonTrade > 0 && <><span>Non-trade rows (deposits etc.)</span><span className="dim">{parsed.nonTrade}</span></>}
                    {(parsed.legsSkipped > 0 || parsed.spreadsSkipped > 0) && <><span>{parsed.legsSkipped ? "Leg rows set aside (part of spread trades)" : "Spread rows set aside (legs kept)"}</span><span className="dim">{parsed.legsSkipped || parsed.spreadsSkipped}</span></>}
                    {parsed.errors.length > 0 && <><span>Unreadable rows</span><span className="warn">{parsed.errors.length}</span></>}
                  </div>
                  {parsed.counts.manual > 0 && (
                    <label className="check" style={{ marginTop: 8 }}>
                      <input type="checkbox" checked={includeManual} onChange={(e) => setIncludeManual(e.target.checked)} />
                      <span>Import the {parsed.counts.manual} manual match{parsed.counts.manual === 1 ? "" : "es"} too<br /><span className="faint">Same broker, product, side, quantity and price within 15 minutes of a ticket entry.</span></span>
                    </label>
                  )}
                  {parsed.errors.length > 0 && <div className="msgs warn">{parsed.errors.slice(0, 4).map((e) => <div key={e}>{e}</div>)}{parsed.errors.length > 4 && <div>…and {parsed.errors.length - 4} more</div>}</div>}
                </div>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn" style={{ flex: 1 }} disabled={busy || missingReq.length > 0 || (!toImport.length && !toRepair.length && !(importCash && cashNew.length))} onClick={doImport}>{busy ? "Importing…" : !toImport.length && !toRepair.length && importCash && cashNew.length ? `Add ${cashNew.length} to Funds` : toImport.length ? `Import ${toImport.length} to ${splitting ? `${acctVals.length} accounts` : effMap.broker ? "brokers" : tb.name}${toRepair.length ? ` · repair ${toRepair.length}` : ""}` : toRepair.length ? `Update ${toRepair.length} stored fill${toRepair.length === 1 ? "" : "s"} with position tickets` : "Nothing new to import"}</button>
                <button className="btn ghost" onClick={reset}>Cancel</button>
              </div>
            </>
          )}
          <input ref={fileRef} type="file" accept=".csv,.txt,.tsv,.xlsx,.xlsm,.xlsb,.xls,.ods,text/csv" hidden onChange={(e) => load(e.target.files?.[0])} />
          {result && <div className={result[0]}>{result[1]}</div>}
        </div>
      </section>

      <section className="panel">
        <div className="ph">
          {/* "23" alone reads like the whole book when a filter is on. Say what it is out of. */}
          <h2>{previewing ? "Preview" : filtered ? "Fills" : "All fills"}<span className="dim">{previewing
            ? `${toImport.length} of ${parsed.rows.length} will be imported`
            : filtered ? `${shown.length} of ${fills.filter((x) => !x.is_leg).length}` : shown.length}</span></h2>
          {!csv && (
            <div className="actions">
              <select className="in" style={{ width: "auto", padding: "4px 8px" }} value={filter.broker} onChange={(e) => setFilter((x) => ({ ...x, broker: e.target.value, product: "" }))} aria-label="Filter by broker">
                <option value="">All brokers</option>{brokers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <select className="in" style={{ width: "auto", padding: "4px 8px" }} value={filter.product} onChange={(e) => setFilter((x) => ({ ...x, product: e.target.value }))} aria-label="Filter by product">
                <option value="">All products</option>{productsInFills.map((p) => <option key={p}>{p}</option>)}
              </select>
              <select className="in" style={{ width: "auto", padding: "4px 8px" }} value={filter.side} onChange={(e) => setFilter((x) => ({ ...x, side: e.target.value }))} aria-label="Filter by buy or sell">
                <option value="">Buy &amp; sell</option><option value="Buy">Buy only</option><option value="Sell">Sell only</option>
              </select>
              <input className="in" style={{ width: "auto", padding: "4px 8px" }} type="date" value={filter.from}
                onChange={(e) => setFilter((x) => ({ ...x, from: e.target.value }))} aria-label="Fills from this date" title="From this date" />
              <input className="in" style={{ width: "auto", padding: "4px 8px" }} type="date" value={filter.to}
                onChange={(e) => setFilter((x) => ({ ...x, to: e.target.value }))} aria-label="Fills up to this date" title="Up to this date" />
              {filtered && <button className="btn ghost" onClick={() => setFilter({ broker: "", product: "", side: "", from: "", to: "" })}>Clear filters</button>}
              {/*
                * Exports WHAT IS ON SCREEN once a filter is on, and says so on the button.
                *
                * It used to hand over every fill in the book whatever was filtered, so
                * narrowing to a week and pressing Export gave you the year — a file that
                * looks like the answer to the question you just asked and is not. The full
                * backup is still what you get with no filter set, and is still what
                * safeDelete offers before deleting anything.
                */}
              <button className="btn ghost" disabled={!shown.length}
                title={filtered
                  ? `The ${shown.length} fills matching these filters, not the whole book`
                  : "Every fill, oldest first"}
                onClick={() => downloadBackup(filtered ? shown : fills, brokers, filtered ? "filtered" : "all")}>
                {filtered ? `Export ${shown.length} shown` : "Export CSV"}
              </button>
              <button className="btn ghost red" disabled={!shown.length || narrowed}
                title={narrowed ? "Clear the product, side and date filters first — deleting only works on a whole broker" : undefined}
                onClick={async () => {
                const one = filter.broker;
                const list = one ? fills.filter((x) => x.broker === filter.broker) : fills;
                const ok = await safeDelete({ fills: list, brokers, label: one ? filter.broker : "all", what: one ? `all ${list.length} ${bname(filter.broker)} fills` : `all ${list.length} fills across every broker`, run: () => (one ? db.deleteBrokerFills(filter.broker) : db.deleteAllFills()) });
                if (ok) await reloadFills();
              }}>{filter.broker && !filter.product ? `Delete ${bname(filter.broker)} fills` : "Delete all"}</button>
            </div>
          )}
        </div>
        {previewing ? (
          <div className="tw tall">
            <table>
              <thead><tr><th className="txt">Status</th><th>Time</th><th className="txt">Broker</th><th className="txt">Product</th><th>Side</th><th>Qty</th><th>Price</th><th>Fee</th><th>Fill ID</th></tr></thead>
              <tbody>{parsed.rows.slice(0, 300).map((x, i) => {
                const willImport = x.status === "new" || (includeManual && x.status === "manual");
                const label = { new: "New", stored: "Already in portal", "file-dup": "Repeated in file", manual: includeManual ? "New (manual match)" : "Matches manual trade" }[x.status];
                const c = willImport ? "ok" : x.status === "manual" ? "warn" : "dim";
                return (
                  <tr key={i} style={willImport ? undefined : { opacity: 0.55 }}>
                    <td className="txt"><span className={`pill ${c}`}><span className={c}>{label}</span></span></td>
                    <td className="dim">{dt(x.ts)}</td><td className="txt dim">{bname(x.broker)}</td><td className="txt">{x.product}</td><td><Side s={x.side} /></td><td>{qty(x.qty)}</td><td>{px(x.price)}</td><td className={x.fee ? "bad" : "faint"}>{x.fee ? x.fee.toFixed(2) : "—"}</td><td className="faint">{shortRef(x.ref)}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        ) : fills.length === 0 ? (
          <div className="empty">No fills stored yet. Choose a broker, then upload its CSV, or record a trade from the ticket.</div>
        ) : (
          <div className="tw tall">
            <table>
              <thead><tr><th>Time</th><th className="txt">Broker</th><th className="txt">Account</th><th className="txt">Product</th><th>Side</th><th>Qty</th><th>Price</th><th>Fee</th><th>Fill ID</th><th className="txt">Source</th><th></th></tr></thead>
              <tbody>
                {shown.slice(0, limit).map((x) => {
                  const key = `${x.broker}|${x.order_id}`;
                  const legs = x.order_id ? legsByOrder[key] : null;
                  const open = legs && openLegs === key;
                  return (
                  <React.Fragment key={x.id}>
                  <tr className={legs ? "clickable" : undefined} onClick={legs ? () => setOpenLegs(open ? null : key) : undefined}>
                    <td className="dim">{dt(x.ts)}</td><td className="txt dim">{bname(x.broker)}</td>
                    <td className="txt faint" title="The broker's own account number, as it appears in the file">{x.account || "—"}</td>
                    <td className="txt">
                      {legs && <span className="faint" style={{ marginRight: 5 }} aria-hidden="true">{open ? "▾" : "▸"}</span>}
                      {x.product}
                      {legs && <span className="tag" style={{ marginLeft: 6 }}>{legs.length} legs</span>}
                    </td>
                    <td><Side s={x.side} /></td><td>{qty(x.qty)}</td><td>{px(x.price)}</td>
                    <td className={+x.fee ? "bad" : "faint"}>{+x.fee ? (+x.fee).toFixed(2) : "—"}</td>
                    <td className="faint">{shortRef(x.ref)}</td><td className="faint txt">{x.source === "csv" ? "CSV" : "Manual"}</td>
                    <td><button className="btn ghost" onClick={async (e) => {
                      e.stopPropagation();
                      const { ok } = await ask({
                        title: "Delete this fill?",
                        body: `${x.side} ${qty(x.qty)} ${x.product} at ${px(x.price)} on ${dt(x.ts)}.`,
                        detail: "Positions and P&L are worked out from the fills, so they will change. Re-importing the file will bring it back.",
                        confirmLabel: "Delete fill", tone: "danger",
                      });
                      if (ok) { await db.deleteFill(x.id); await reloadFills(); }
                    }} aria-label="Delete fill">✕</button></td>
                  </tr>
                  {open && legs.map((g) => (
                    <tr key={g.id} className="leg">
                      <td className="faint">{dt(g.ts)}</td><td></td><td></td>
                      <td className="txt faint" style={{ paddingLeft: 28 }}>{g.product}</td>
                      <td><Side s={g.side} /></td><td className="faint">{qty(g.qty)}</td><td className="faint">{px(g.price)}</td>
                      <td colSpan={4} className="txt faint" style={{ fontSize: 11 }}>leg of this spread · not counted in the position</td>
                    </tr>
                  ))}
                  </React.Fragment>
                  );
                })}
              </tbody>
            </table>
            {shown.length > limit && <div className="pb"><button className="btn ghost" onClick={() => setLimit(limit + 500)}>Show {Math.min(500, shown.length - limit)} more</button></div>}
          </div>
        )}
      </section>
    </div>
  );
}

// ---------- closed ----------
function ClosedTab({ pf, settings, setSettings, view, fills }) {
  const [filter, setFilter] = useState({ broker: view !== "all" ? view : "", product: "", from: "", to: "" });
  /*
   * Which rows are open — a set, not one row at a time.
   *
   * Opening a trade used to close whichever was already open, so two trades in the same
   * spread could not be read against each other, which is the main reason for opening one
   * at all. Keyed by the trade (src/lib/closedExport.js) rather than by its position in the
   * list: an index belongs to a filtered list, so narrowing a date range would leave
   * whichever trade now sat at that position expanded instead.
   */
  const [openRows, setOpenRows] = useState(() => new Set());
  const [msg, setMsg] = useState(null);
  // Spread legs, keyed by the broker order they belong to, so a closed trade can show
  // what its two instruments actually filled at going in and coming out.
  const legsByOrder = useMemo(() => {
    const m = {};
    (fills || []).forEach((f) => { if (f.is_leg && f.order_id) (m[`${f.broker}|${f.order_id}`] ||= []).push(f); });
    return m;
  }, [fills]);
  const legsFor = (broker, orders) => (orders || []).flatMap((o) => legsByOrder[`${broker}|${o}`] || []);
  const bname = (id) => settings.brokers.find((b) => b.id === id)?.name || id;
  // Summed from the products that made the day, so the day and the rows under it can never
  // disagree about size.
  const lotsOn = (d) => (parts.get(d) || []).reduce((a, g) => a + g.lots, 0);
  /*
   * Dates are matched on the CLOSE, and on the local calendar day.
   *
   * The close is the day the money was decided, which is how realized P&L is booked
   * everywhere else here — filtering on the open would put a trade in a month it did not
   * pay in. Several of the rows on this very screen opened in August and closed in
   * September, so the two answers genuinely differ.
   *
   * Local day, so "from 12 Sep to 12 Sep" keeps the whole of the 12th rather than cutting
   * it at midnight UTC.
   */
  const inRange = (c) => {
    if (!filter.from && !filter.to) return true;
    if (!c.closeTs) return false;
    const d = dayKey(c.closeTs);
    return (!filter.from || d >= filter.from) && (!filter.to || d <= filter.to);
  };
  const closed = pf.book.closed.filter((c) =>
    (!filter.broker || c.broker === filter.broker) && (!filter.product || c.product === filter.product) && inRange(c));
  const narrowed = Boolean(filter.broker || filter.product || filter.from || filter.to);
  const allClosed = pf.book.closed.length;
  /*
   * Each row with its legs and its key, worked out once.
   *
   * The totals below, the table, the footer, the CSV and the printed page are all built
   * from this one list, so a figure cannot differ between what is on screen and what is
   * taken off it.
   */
  const rows = closed.map((c) => {
    const inLegs = legsFor(c.broker, c.openOrders), outLegs = legsFor(c.broker, c.closeOrders);
    return { c, key: closedKey(c), inLegs, outLegs, hasLegs: inLegs.length > 0 || outLegs.length > 0 };
  });
  const expandable = rows.filter((r) => r.hasLegs);
  const allExpanded = expandable.length > 0 && expandable.every((r) => openRows.has(r.key));
  const sums = closedTotals(closed);
  const total = sums.pnl;
  const wins = closed.filter((c) => c.pnl > 0), losses = closed.filter((c) => c.pnl < 0);
  const today = sum(pf.book.realized.filter((r) => isToday(r.ts) && (!filter.broker || r.broker === filter.broker)), (r) => r.pnl);
  const products = [...new Set(pf.book.closed.filter((c) => !filter.broker || c.broker === filter.broker).map((c) => c.product))].sort();
  /*
   * A season's drawdown in red at the top of the page is not information anybody needs
   * repeated — it is just there. "Hide figures" in the header puts it away, along with the
   * money across the top and the performance row on Analysis: one switch, reachable from
   * any tab, because wanting the numbers out of sight is not a per-page mood.
   *
   * A display choice and nothing more. The trades, the fees and every figure worked out
   * from them are untouched.
   */
  const hidden = Boolean(settings.prefs?.hideFigures);

  const label = filterLabel(filter, { brokerName: bname });
  /*
   * A spread's legs go into both exports when that trade is open on screen, and not when it
   * is folded — the same promise the rest of this makes, that what leaves is what was on
   * screen. "Expand all" is therefore also "export everything", which is one button rather
   * than a second set of options nobody would find.
   */
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const legsOf = (c) => {
    const r = byKey.get(closedKey(c));
    return r && openRows.has(r.key) ? { entry: r.inLegs, exit: r.outLegs } : null;
  };
  const legRowCount = rows.filter((r) => openRows.has(r.key)).reduce((t, r) => t + r.inLegs.length + r.outLegs.length, 0);
  const exportCsv = () => {
    setMsg(null);
    saveCsv(closedCsv(closed, { filter, brokerName: bname, legsOf }), closedFileName(filter, "csv", { brokerName: bname }));
  };
  /*
   * The printed page is built from the SAME formatters the screen uses, so the paper and the
   * screen cannot disagree about a figure. "Hide figures" is deliberately not applied: the
   * switch is about what is on a screen somebody might be standing behind, and a document
   * asked for on purpose, with the money left out, would be a document nobody wanted.
   */
  const exportPdf = () => {
    const html = closedPrintHtml({
      title: "Closed trades",
      subtitle: label,
      meta: [`Exported ${new Date().toLocaleString()}`,
        `${sums.trades} trade${sums.trades === 1 ? "" : "s"} · ${qty(sums.lots)} lots`,
        `Realized P&L ${signed(sums.pnl)}`],
      columns: ["Broker", "Product", "Side", "Lots", "Entry", "Exit", "Opened", "Closed", "Fees", "Realized P&L"],
      align: [false, false, false, true, true, true, false, false, true, true],
      /*
       * Each trade, with its legs beneath it when it is open on screen. A leg's price and
       * time sit in the Entry pair or the Exit pair depending on which side it filled, and
       * it carries no P&L — the money belongs to the trade above it, and repeating it would
       * make the column stop adding up to the total at the foot.
       */
      rows: closed.flatMap((c) => {
        const out = [[bname(c.broker), c.product, c.side, qty(c.qty), px(c.avgEntry), px(c.avgExit),
          dt(c.openTs), dt(c.closeTs), c.fees ? money(c.fees) : "—", signed(c.pnl)]];
        const l = legsOf(c);
        const leg = (g, side) => ({
          cls: "leg",
          cells: [`${side} leg`, g.product, g.side, qty(g.qty),
            side === "Entry" ? px(g.price) : "", side === "Exit" ? px(g.price) : "",
            side === "Entry" ? dt(g.ts) : "", side === "Exit" ? dt(g.ts) : "", "", ""],
        });
        for (const g of l?.entry || []) out.push(leg(g, "Entry"));
        for (const g of l?.exit || []) out.push(leg(g, "Exit"));
        return out;
      }),
      totalRow: ["Total", "", "", qty(sums.lots), "", "", "", "", sums.fees ? money(sums.fees) : "—", signed(sums.pnl)],
      note: `Realized P&L only — open positions are not counted. ${sums.wins} won, ${sums.losses} lost`
        + `${sums.flat ? `, ${sums.flat} scratched` : ""}. FIFO-matched for futures brokers, per ticket for MT5 hedging.`
        + (legRowCount ? ` Spread legs are shown beneath their trade and carry no P&L of their own.` : ""),
    });
    setMsg(printDocument(html) ? null
      : ["bad", "Your browser blocked the print window. Allow pop-ups for this site and press Save as PDF again."]);
  };

  return (
    <section className="panel">
      {!hidden && (
        <div className="strip">
          <div className="kpi"><label>Realized P&L</label><b className={pc(total)}>{signed(total)}</b></div>
          <div className="kpi"><label>Today</label><b className={pc(today)}>{signed(today)}</b></div>
          <div className="kpi"><label>Closed trades</label><b>{closed.length}</b></div>
          <div className="kpi"><label>Win rate</label><b>{closed.length ? pct(wins.length / closed.length) : "—"}</b></div>
          <div className="kpi"><label>Avg win</label><b className="ok">{wins.length ? money(sum(wins, (c) => c.pnl) / wins.length) : "—"}</b></div>
          <div className="kpi"><label>Avg loss</label><b className="bad">{losses.length ? money(sum(losses, (c) => c.pnl) / losses.length) : "—"}</b></div>
        </div>
      )}
      {/*
        * Said out loud whenever a filter is on.
        *
        * Every figure in the row above is worked out from the filtered trades, so with a
        * date range set "Realized P&L" is the range's, not the book's — and there is nothing
        * on the tile to say which. A number read off a screen and put in a statement has to
        * know what it covers. Today is the exception and says so: it is always today.
        */}
      {!hidden && narrowed && (
        <div className="pb faint" style={{ fontSize: 11, paddingTop: 8, paddingBottom: 0 }}>
          Filtered: {closed.length} of {allClosed} closed trades
          {filter.from || filter.to
            ? ` closed ${filter.from ? `on or after ${filter.from}` : ""}${filter.from && filter.to ? " and " : ""}${filter.to ? `on or before ${filter.to}` : ""}`
            : ""}.
          {" "}Every figure above covers only these — except Today, which is always today.
        </div>
      )}
      <div className="ph">
        <h2>Closed trades<span className="dim">FIFO-matched for futures brokers, per ticket for MT5 hedging</span></h2>
        <div className="actions">
          <select className="in" style={{ width: "auto", padding: "4px 8px" }} value={filter.broker}
            /* Product is cleared with the broker because the product list is the broker's;
               the dates are not, so they are kept. */
            onChange={(e) => setFilter((x) => ({ ...x, broker: e.target.value, product: "" }))} aria-label="Filter by broker">
            <option value="">All brokers</option>{settings.brokers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select className="in" style={{ width: "auto", padding: "4px 8px" }} value={filter.product} onChange={(e) => setFilter((x) => ({ ...x, product: e.target.value }))} aria-label="Filter by product">
            <option value="">All products</option>{products.map((p) => <option key={p}>{p}</option>)}
          </select>
          <input className="in" style={{ width: "auto", padding: "4px 8px" }} type="date" value={filter.from}
            onChange={(e) => setFilter((x) => ({ ...x, from: e.target.value }))}
            aria-label="Closed on or after this date" title="Closed on or after this date" />
          <input className="in" style={{ width: "auto", padding: "4px 8px" }} type="date" value={filter.to}
            onChange={(e) => setFilter((x) => ({ ...x, to: e.target.value }))}
            aria-label="Closed on or before this date" title="Closed on or before this date" />
          {expandable.length > 0 && (
            <button className="btn ghost" onClick={() => setOpenRows(allExpanded ? new Set() : new Set(expandable.map((r) => r.key)))}
              title={allExpanded ? "Fold every spread's legs away" : "Show the legs of every spread on screen"}>
              {allExpanded ? "Collapse all" : `Expand all (${expandable.length})`}
            </button>
          )}
          {/*
            * Both exports take WHAT IS ON SCREEN, filters and all, and say so inside the
            * file — a CSV that quietly held the whole book when the screen showed one week
            * is the kind of thing found out only once the figure is in a statement.
            */}
          {/* The legs rule is said on both buttons rather than left to be discovered: an
              export that silently depends on what is expanded is a surprise either way. */}
          <button className="btn ghost" disabled={!closed.length} onClick={exportCsv}
            title={`${narrowed ? `The ${closed.length} trades on screen` : "Every closed trade"}. `
              + (legRowCount ? `Includes ${legRowCount} spread leg${legRowCount === 1 ? "" : "s"} from the trades you have expanded.`
                : "Expand trades to include their spread legs.")}>
            Export CSV
          </button>
          <button className="btn ghost" disabled={!closed.length} onClick={exportPdf}
            title={`Opens a print view — choose "Save as PDF" in your browser's print dialog. `
              + (legRowCount ? `Includes ${legRowCount} spread leg${legRowCount === 1 ? "" : "s"} from the trades you have expanded.`
                : "Expand trades to include their spread legs.")}>
            Save as PDF
          </button>
          {narrowed && <button className="btn ghost" onClick={() => setFilter({ broker: "", product: "", from: "", to: "" })}>Clear filters</button>}
        </div>
      </div>
      {msg && <div className="pb" style={{ paddingTop: 0 }}><div className={`signin-err ${msg[0] === "bad" ? "" : "warn"}`}>{msg[1]}</div></div>}
      {closed.length === 0 ? <div className="empty">No closed trades yet.</div> : (
        <div className="tw tall">
          <table>
            <thead><tr><th className="txt">Broker</th><th className="txt">Product</th><th>Side</th><th>Lots</th><th>Entry</th><th>Exit</th><th>Opened</th><th>Closed</th><th>Fees</th><th>Realized P&L</th></tr></thead>
            <tbody>
              {rows.map(({ c, key, inLegs, outLegs, hasLegs }, i) => {
                const isOpen = openRows.has(key);
                const toggle = () => setOpenRows((s) => {
                  const next = new Set(s);
                  next.has(key) ? next.delete(key) : next.add(key);
                  return next;
                });
                return (
                <React.Fragment key={key}>
                <tr className={hasLegs ? "clickable" : undefined} onClick={hasLegs ? toggle : undefined}>
                  <td className="txt dim">{bname(c.broker)}</td>
                  <td className="txt">
                    {hasLegs && <span className="faint" style={{ marginRight: 5 }} aria-hidden="true">{isOpen ? "▾" : "▸"}</span>}
                    <b>{c.product}</b>
                  </td>
                  <td><Side s={c.side} /></td><td>{qty(c.qty)}</td>
                  <td>{px(c.avgEntry)}</td><td>{px(c.avgExit)}</td><td className="dim">{dt(c.openTs)}</td><td className="dim">{dt(c.closeTs)}</td>
                  <td className={c.fees ? "bad" : "faint"}>{c.fees ? money(c.fees) : "—"}</td><td className={pc(c.pnl)}><b>{signed(c.pnl)}</b></td>
                </tr>
                {isOpen && [["Entry", inLegs], ["Exit", outLegs]].map(([lab, ls]) =>
                  ls.length ? ls.map((g) => (
                    <tr key={`${lab}-${g.id}`} className="leg">
                      <td className="txt faint">{lab} leg</td>
                      <td className="txt faint" style={{ paddingLeft: 28 }}>{g.product}</td>
                      <td><Side s={g.side} /></td><td className="faint">{qty(g.qty)}</td>
                      <td className="faint" colSpan={2}>{px(g.price)}</td>
                      <td className="faint" colSpan={2}>{dt(g.ts)}</td>
                      <td colSpan={2} className="txt faint" style={{ fontSize: 11 }}>
                        {lab === "Entry" ? "filled when the spread was opened" : "filled when the spread was closed"}
                      </td>
                    </tr>
                  )) : (
                    <tr key={lab} className="leg">
                      <td className="txt faint">{lab} leg</td>
                      <td colSpan={9} className="txt faint" style={{ fontSize: 11 }}>No legs recorded for this side — re-import the fills to capture them.</td>
                    </tr>
                  )
                )}
                </React.Fragment>
                );
              })}
            </tbody>
            {/*
              * The total, at the foot of the column it totals.
              *
              * The tile at the top of the panel already follows the filter, but it is a
              * screen away once a month of trades is scrolled, and a column of figures
              * invites adding up — so the answer belongs where the eye ends, not only
              * where it started. Both are summed from the same filtered rows.
              */}
            <tfoot>
              <tr className="total">
                <td className="txt" colSpan={3}>
                  <b>Total</b>
                  <span className="faint" style={{ fontSize: 11, marginLeft: 6 }}>
                    {narrowed ? `${label} · ${sums.trades} of ${allClosed} trades` : `all ${sums.trades} closed trades`}
                  </span>
                </td>
                <td>{qty(sums.lots)}</td>
                <td colSpan={4}></td>
                <td className={sums.fees ? "bad" : "faint"}>{hidden ? "•••" : sums.fees ? money(sums.fees) : "—"}</td>
                <td className={pc(sums.pnl)}><b>{hidden ? "•••" : signed(sums.pnl)}</b></td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}

// ---------- settings ----------
/*
 * Panels the trader can rearrange.
 *
 * `items` is [{ id, title, node }] in the order the code declares them; the saved order is a
 * preference laid over that. Dragging reorders live rather than showing an insertion marker,
 * because on cards this size the answer to "where will it land" should be the layout itself.
 *
 * The grip is a real button, and the arrow keys move a panel one place. A rearrangement that
 * can only be done with a mouse is a rearrangement some people cannot do at all — and the
 * keyboard path is also the one that works when a drag is fighting a text field.
 *
 * Only the grip starts a drag: the panels are full of inputs, and making the whole card
 * draggable would take selecting text inside them away.
 */
function Sortable({ className, storeKey, items, settings, setSettings }) {
  const [dragId, setDragId] = useState(null);
  const [live, setLive] = useState(null);
  const [armed, setArmed] = useState(null);

  const ids = items.map((i) => i.id);
  const saved = settings.prefs?.order?.[storeKey];
  const order = live || applyOrder(ids, saved);
  const byId = Object.fromEntries(items.map((i) => [i.id, i]));

  const save = (next) => setSettings((s) => ({ ...s, prefs: { ...s.prefs, order: { ...(s.prefs?.order || {}), [storeKey]: next } } }));
  const reset = () => setSettings((s) => {
    const { [storeKey]: _drop, ...rest } = s.prefs?.order || {};
    return { ...s, prefs: { ...s.prefs, order: rest } };
  });

  const onKey = (id) => (e) => {
    const d = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = moveBy(order, id, d);
    if (next !== order) save(next);
  };

  return (
    <>
      {isCustomised(ids, saved) && (
        <div className="layoutbar">
          <span className="faint">Your own arrangement</span>
          <button className="btn ghost" onClick={reset}>Reset layout</button>
        </div>
      )}
      <div className={className}>
        {order.map((id) => {
          const item = byId[id];
          if (!item) return null;
          return (
            <div
              key={id}
              className={`movable${dragId === id ? " dragging" : ""}`}
              draggable={armed === id}
              onDragStart={(e) => { setDragId(id); setLive(order); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", id); }}
              onDragEnd={() => { if (live) save(live); setDragId(null); setLive(null); setArmed(null); }}
              onDragOver={(e) => {
                if (!dragId || dragId === id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setLive((cur) => {
                  const from = cur || order;
                  const to = from.indexOf(id);
                  return from.indexOf(dragId) === to ? from : moveTo(from, dragId, to);
                });
              }}
              onDrop={(e) => e.preventDefault()}
            >
              <button
                type="button"
                className="grip"
                aria-label={`Move ${item.title} — drag, or use the arrow keys`}
                title={`Drag to move ${item.title}, or use the arrow keys`}
                onMouseDown={() => setArmed(id)}
                onTouchStart={() => setArmed(id)}
                onBlur={() => setArmed((a) => (a === id ? null : a))}
                onKeyDown={onKey(id)}
              >⠿</button>
              {item.node}
            </div>
          );
        })}
      </div>
    </>
  );
}

/*
 * One file that holds everything, and the way back from it.
 *
 * The emergency this is for is not "I deleted a fill" — the Fills tab already offers a CSV
 * before any delete. It is "the account is gone": a database lost, a project paused and
 * purged, a sign-in that no longer works. So the file is written to be restorable into a
 * DIFFERENT account (src/lib/backup.js strips the row ids that tie it to this one), and
 * the restore adds rather than replaces, because the usual mistake is restoring an old
 * backup over newer work.
 */
function BackupPanel({ settings, setSettings, fills, stmtRows, reloadFills, reloadStatements }) {
  const ask = useConfirm();
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState(null);
  const fileRef = useRef(null);

  const download = async () => {
    setBusy("Collecting everything…");
    setMsg(null);
    try {
      /*
       * Read from the database, not from what this screen happens to be holding. The screen
       * can be filtered, or a tab behind; a backup that quietly held a subset would only be
       * discovered on the day it was needed.
       */
      const [sNow, fNow, stNow] = await Promise.all([
        db.loadSettings().catch(() => null),
        db.loadFills(),
        db.loadStatements().catch(() => []),
      ]);
      const backup = buildBackup({ settings: sNow ?? settings, fills: fNow, statements: stNow });
      setBusy("Making the zip…");
      const blob = await backupZip(backup);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = backupName();
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      setMsg(["ok", `Backup downloaded — ${backup.counts.fills} fill${backup.counts.fills === 1 ? "" : "s"}, ${backup.counts.statements} statement${backup.counts.statements === 1 ? "" : "s"}, and your settings.`]);
    } catch (e) {
      setMsg(["bad", `Couldn't make the backup: ${e.message}`]);
    }
    setBusy("");
  };

  const restore = async (file) => {
    if (fileRef.current) fileRef.current.value = "";
    if (!file) return;
    setBusy("Reading the file…");
    setMsg(null);
    let backup, problems;
    try { ({ backup, problems } = await readBackupFile(file)); }
    catch (e) { setBusy(""); setMsg(["bad", `Couldn't read that file: ${e.message}`]); return; }
    setBusy("");
    // A backup that does not read is never restored in part: src/lib/backup.js says why.
    if (!backup) { setMsg(["bad", problems[0]]); return; }

    const s = backupSummary(backup);
    const plan = restorePlan(backup, { fills, statements: stmtRows, settings });
    const taken = s.takenAt ? new Date(s.takenAt).toLocaleString() : "an unknown date";
    const lines = [
      `This backup was taken on ${taken}.`,
      "",
      plan.newFills ? `${plan.newFills} fill${plan.newFills === 1 ? "" : "s"} will be added.` : "No new fills — every fill in it is already here.",
      plan.newStatements ? `${plan.newStatements} statement${plan.newStatements === 1 ? "" : "s"} will be added.` : "No new statements — every statement in it is already here.",
    ];
    if (plan.sameFills || plan.sameStatements) lines.push(`${plan.sameFills} fill${plan.sameFills === 1 ? "" : "s"} and ${plan.sameStatements} statement${plan.sameStatements === 1 ? "" : "s"} in the file are already here and will be left alone.`);

    const { ok, checked } = await ask({
      title: plan.nothingToDo && !plan.settingsDiffer ? "Nothing to restore" : "Restore from this backup?",
      body: lines.join("\n"),
      detail: "Restoring only adds. Nothing already in your account is removed or overwritten by it"
        + (plan.settingsDiffer ? " — except your settings, if you tick the box below." : "."),
      checkbox: plan.settingsDiffer
        ? { label: "Also replace my settings (brokers, products, limits, marks, cash) with the ones in the backup", defaultChecked: false }
        : null,
      confirmLabel: plan.nothingToDo && !plan.settingsDiffer ? "Close" : "Restore",
      tone: plan.settingsDiffer ? "danger" : undefined,
    });
    if (!ok || (plan.nothingToDo && !checked)) { if (plan.nothingToDo) setMsg(["ok", "Nothing to restore — everything in that backup is already here."]); return; }

    setBusy("Restoring…");
    const done = [];
    const failed = [];
    /*
     * Each part on its own, and the settings LAST.
     *
     * A restore that fell over halfway should still have put back what it managed, and the
     * settings are the only destructive part, so they go after the additive ones have
     * succeeded rather than before.
     */
    try {
      if (backup.fills.length) { const r = await db.addFills(backup.fills); done.push(`${r.added ?? 0} fill${(r.added ?? 0) === 1 ? "" : "s"} added`); }
    } catch (e) { failed.push(`fills (${e.message})`); }
    try {
      if (backup.statements.length) { const n = await db.saveStatements(backup.statements); done.push(`${n} statement${n === 1 ? "" : "s"} added`); }
    } catch (e) { failed.push(`statements (${e.message})`); }
    if (checked && backup.settings) {
      try { await db.saveSettings(backup.settings); setSettings(backup.settings); done.push("settings replaced"); }
      catch (e) { failed.push(`settings (${e.message})`); }
    }

    await Promise.all([reloadFills?.(), reloadStatements?.()]);
    setBusy("");
    setMsg([failed.length ? "bad" : "ok",
      [done.length ? `Restored: ${done.join(" · ")}.` : "Nothing needed restoring.",
       failed.length ? `Could not restore ${failed.join("; ")}.` : ""].filter(Boolean).join(" ")]);
  };

  const n = { fills: fills.length, statements: stmtRows?.length || 0 };

  return (
    <section className="panel">
      <div className="ph">
        <h2>Backup<span className="dim">everything in one file</span></h2>
        <span className="faint" style={{ fontSize: 11 }}>{n.fills} fill{n.fills === 1 ? "" : "s"} · {n.statements} statement{n.statements === 1 ? "" : "s"} · your settings</span>
      </div>
      <div className="pb">
        <p className="faint" style={{ fontSize: 12, margin: "0 0 10px" }}>
          One zip with every fill, every statement RAMP has opened, and all your settings — brokers,
          products, limits, marks and cash. Keep it somewhere you would keep a broker statement:
          it holds your positions and balances. It holds <b>no passwords</b> of any kind.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn" disabled={!!busy} onClick={download}>
            {busy === "Collecting everything…" || busy === "Making the zip…" ? busy : "Download backup"}
          </button>
          <button type="button" className="btn ghost" disabled={!!busy} onClick={() => fileRef.current?.click()}>
            Restore from backup
          </button>
          {/* The zip as downloaded, or the bare JSON for somebody who unzipped it first. */}
          <input ref={fileRef} type="file" accept=".zip,.json,application/zip,application/json" style={{ display: "none" }}
            onChange={(e) => restore(e.target.files?.[0])} />
        </div>
        {busy && busy !== "Collecting everything…" && busy !== "Making the zip…" && <div className="faint" style={{ fontSize: 12, marginTop: 8 }}>{busy}</div>}
        {msg && <div className={`signin-err ${msg[0] === "bad" ? "" : "warn"}`} style={{ marginTop: 10 }}>{msg[1]}</div>}
        <p className="faint" style={{ fontSize: 11, margin: "10px 0 0" }}>
          Restoring <b>adds; it never deletes</b> — a fill already here is left alone, and an old
          backup cannot undo newer work. Settings are the one thing that replaces rather than
          merges, and RAMP asks first. The original password-protected statement zips are not in
          the file: RAMP keeps the figures it read out of them, not the files themselves.
        </p>
      </div>
    </section>
  );
}

function SettingsTab({ settings, setSettings, pf, fills, reloadFills, stmtRows, reloadStatements }) {
  const addBroker = () => {
    const id = `b${Date.now().toString(36)}`;
    setSettings((s) => ({ ...s, brokers: [...s.brokers, { ...NEW_BROKER, id, name: `Broker ${s.brokers.length + 1}` }] }));
  };
  return (
    /*
     * Two bands, not one grid.
     *
     * Everything used to be a sibling in one auto-fit grid, so a broker card - tall, and
     * carrying a table six columns wide - was squeezed into a 320px track and set the row
     * height for every short panel beside it. That is where the white space came from, and
     * why the product table was clipped.
     *
     * So: the short configuration panels flow in columns that pack by height, and the broker
     * cards get the full width they need underneath.
     */
    <div className="grid-settings">
      <Sortable className="setcards" storeKey="settings" settings={settings} setSettings={setSettings}
        items={[
          { id: "limits", title: "Your limits", node: <LimitsPanel settings={settings} setSettings={setSettings} pf={pf} addBroker={addBroker} /> },
          /* Before "Delete or reset data", deliberately: the thing you want in reach the
             moment before you destroy something is the thing that gets it back. */
          ...(isRemote ? [{ id: "mylogin", title: "Your login", node: <MyLoginPanel /> }] : []),
          { id: "backup", title: "Backup", node: <BackupPanel settings={settings} setSettings={setSettings} fills={fills} stmtRows={stmtRows} reloadFills={reloadFills} reloadStatements={reloadStatements} /> },
          { id: "reset", title: "Delete or reset data", node: <ResetPanel settings={settings} setSettings={setSettings} fills={fills} reloadFills={reloadFills} /> },
          /* Only where there is an account to close. In browser-storage mode there is no
             server, no subscription and nobody to ask — "delete all fills" is already the
             whole of it, so the panel is absent rather than present and inert. */
          ...(isRemote ? [{ id: "close", title: "Close your account", node: <CloseAccountPanel fills={fills} brokers={settings.brokers} /> }] : []),
          { id: "version", title: "Version", node: <BuildStamp /> },
        ]} />

      {settings.brokers.map((b) => (
        <BrokerCard key={b.id} b={b} acc={pf.acct(b.id)} minRatio={settings.limits.minRatio} includeRealized={!!settings.limits.includeRealized} used={fills.some((f) => f.broker === b.id)} inUse={new Set(pf.rows.filter((r) => r.broker === b.id).map((r) => r.product))}
          setSettings={setSettings} />
      ))}
    </div>
  );
}

/*
 * Which build this browser is actually running.
 *
 * "Is the fix live yet?" cost several rounds of guessing, because nothing on screen said.
 * A fix could be written, pushed, built and served, and the only way to tell whether it had
 * arrived was to hunt for the behaviour it changed — and a stale cached bundle looks
 * exactly like a bug that was never fixed.
 *
 * Copyable, because the point is to be able to say which build you are on.
 */
function BuildStamp() {
  const [copied, setCopied] = useState(false);
  const built = new Date(__BUILD_TIME__);
  const stamp = `${__BUILD_COMMIT__} · ${built.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return (
    <section className="panel">
      <div className="ph"><h2>Version</h2><span className="faint" style={{ fontSize: 11 }}>What this browser is running</span></div>
      <div className="pb">
        <div className="fg c2" style={{ alignItems: "end" }}>
          <F label="Build" hint={`Built ${built.toLocaleString()}`}>
            <input className="in" readOnly value={stamp} onFocus={(e) => e.target.select()}
              style={{ fontFamily: "var(--num)", fontSize: 12 }} aria-label="Build identifier" />
          </F>
          <button className="btn ghost" onClick={async () => {
            try { await navigator.clipboard.writeText(stamp); setCopied(true); setTimeout(() => setCopied(false), 2000); }
            catch { setCopied(false); }
          }}>{copied ? "Copied" : "Copy"}</button>
        </div>
        <p className="faint" style={{ fontSize: 11, marginTop: 8, marginBottom: 0 }}>
          If something that was fixed still looks broken, check this first: a page held in the
          browser's cache shows the old build and is indistinguishable from the fix not working.
          A hard refresh — Ctrl+Shift+R, or Cmd+Shift+R on a Mac — fetches the current one.
        </p>
      </div>
    </section>
  );
}

function LimitsPanel({ settings, setSettings, pf, addBroker }) {
  const [d, setD, dirty, discard] = useDraft(settings.limits);
  useDirtyFlag("limits", dirty);
  const set = (k, v) => setD((x) => ({ ...x, [k]: v }));
  const lnum = (k, props = {}) => <input className="in" type="number" value={d[k]} onChange={(e) => set(k, e.target.value)} {...props} />;
  const save = () => setSettings((s) => ({ ...s, limits: { ...s.limits, ...d } }));
  return (
    <section className="panel">
      <div className="ph"><h2>Your limits</h2><span className="faint" style={{ fontSize: 11 }}>Apply to every broker</span></div>
      <div className="pb">
        <div className="fg c2">
          <F label="Minimum TNE/IM (%)" hint="Per broker account; new trades below it are flagged">{lnum("minRatio")}</F>
          <F label="Max open positions" hint="Across all brokers">{lnum("maxTrades")}</F>
          <F label="Max risk per trade (% of that broker's capital)">{lnum("maxRiskPct", { step: 0.1 })}</F>
          {/* Across the desk where that means something; per account where it does not. */}
          <F label={`Daily loss limit (% of ${pf.dailyCap === null ? "each account's" : "total"} capital)`}
            hint={pf.dailyCap === null ? "Applied per account — your accounts are in different currencies" : (dirty ? "Saved figure: " + money(pf.dailyCap) : money(pf.dailyCap))}>{lnum("dailyLossPct", { step: 0.1 })}</F>
        </div>
        <div className="sep" />
        {!d.includeRealized && settings.brokers.some((b) => matchOf(b) === "lifo" && !pf.acct(b.id)?.fund?.fromLedger) && (
          <small className="warn" style={{ display: "block", marginBottom: 6 }}>
            {settings.brokers.filter((b) => matchOf(b) === "lifo" && !pf.acct(b.id)?.fund?.fromLedger).map((b) => b.name).join(", ")}
            {" "}match closing trades LIFO. While this is unticked, that account's equity is capital plus open P&amp;L only —
            and open P&amp;L is the half that moves when the matching method changes.
          </small>
        )}
        <label className="check">
          <input type="checkbox" checked={!!d.includeRealized} onChange={(e) => set("includeRealized", e.target.checked)} />
          {/* The total is only meaningful while every account is in the same money; with
              several it would add rupees to dollars, so it is named per account instead. */}
          <span>Add realized P&L (after fees) to each account's equity{pf.dailyCap === null
            ? <> (<span className="faint">{pf.accounts.map((a) => `${a.name} ${signed(a.realizedAll, a.currency)}`).join(" · ")}</span>)</>
            : <> (<span className={`num ${pc(pf.total.realizedAll)}`}>{signed(pf.total.realizedAll)}</span> in total)</>}<br /><span className="faint">Untick if you update each broker's capital yourself after closing trades.</span></span>
        </label>
      </div>
      <SaveBar dirty={dirty} onSave={save} onDiscard={discard} savedNote="Limits are up to date" />
      <div className="pb"><button className="btn full" onClick={addBroker}>Add broker account</button></div>
    </section>
  );
}

function BrokerCard({ b, acc, used, inUse, setSettings, minRatio, includeRealized }) {
  const ask = useConfirm();
  const [newP, setNewP] = useState("");
  const [d, setD, dirty, discard] = useDraft(b);
  useDirtyFlag(`broker:${b.id}`, dirty);
  // Products the trader took out here, so an import re-adding them on save can't undo it.
  const dropped = useRef(new Set());
  const set = (k) => (e) => setD((x) => ({ ...x, [k]: e.target.value }));
  const setP = (p, k, v) => setD((x) => ({ ...x, products: { ...x.products, [p]: { ...x.products?.[p], [k]: v } } }));
  const lev = d.method === "leverage";
  const addProduct = () => {
    const p = newP.trim();
    if (!p || d.products?.[p]) return;
    dropped.current.delete(p);
    setP(p, "size", lev ? 100 : 1000);
    setNewP("");
  };
  const dropProduct = (p) => {
    dropped.current.add(p);
    setD((x) => { const { [p]: _gone, ...rest } = x.products || {}; return { ...x, products: rest }; });
  };
  const save = () => setSettings((s) => ({
    ...s,
    brokers: s.brokers.map((x) => {
      if (x.id !== b.id) return x;
      // A product an import added while this card was open is kept, unless it was removed here.
      const added = Object.fromEntries(Object.entries(x.products || {}).filter(([p]) => !(p in (d.products || {})) && !dropped.current.has(p)));
      return { ...d, products: { ...d.products, ...added } };
    }),
  }));
  const remove = async () => {
    if (used) return;
    const { ok } = await ask({
      title: `Remove ${b.name}?`,
      body: "Its capital, margins, contract sizes and commission settings will be removed.",
      detail: "It has no fills, so no trade history is lost. Uploading a file for this account again recreates it with default settings.",
      confirmLabel: "Remove account", tone: "danger",
    });
    if (ok) setSettings((s) => ({ ...s, brokers: s.brokers.filter((x) => x.id !== b.id), view: s.view === b.id ? "all" : s.view }));
  };
  return (
    <section className="panel">
      <div className="ph">
        <h2>{d.name}<span className="dim">{basis(d)}</span></h2>
        <div className="actions">
          {acc && isFinite(acc.ratio) && <span className="num" style={{ fontSize: 12 }}>TNE/IM <b>{ratioTxt(acc.ratio)}</b></span>}
          <button className="btn ghost" disabled={used} title={used ? "This broker has fills. Delete them first to remove it." : "Remove broker"} onClick={remove}>Remove</button>
        </div>
      </div>
      <div className="pb">
        <div className="fg c2">
          <F label="Broker / account name"><input className="in" value={d.name} onChange={set("name")} /></F>
          {/*
            The currency this account is denominated in — capital, margin per lot, prices
            and P&L all in it. RAMP does not convert between currencies and will not: a
            converted P&L carries an exchange gain your broker statement does not have, and
            the statement is what you reconcile against. What it does instead is stop
            offering a combined view once your accounts disagree. See mixedCurrency.
          */}
          <F label="Currency" hint="Everything on this account is in it. No conversion is ever applied.">
            <select className="in" value={d.currency || "USD"} onChange={set("currency")}>
              {["USD","INR","EUR","GBP","JPY","AUD","CAD","CHF","SGD","AED","HKD","CNY"].map((c) => (
                <option key={c} value={c}>{c} {symbolFor(c).trim()}</option>
              ))}
            </select>
          </F>
          {acc?.fund?.fromLedger
            ? <F label={`Capital in this account (${symbolFor(d.currency).trim()})`} hint="Net deposits from the Funds tab"><div className="in num" style={{ background: "var(--panel2)" }}>{money(acc.fund.net, d.currency)}</div></F>
            : <F label={`Capital in this account (${symbolFor(d.currency).trim()})`} hint="Or record deposits in the Funds tab"><input className="in" type="number" value={d.capital} onChange={set("capital")} /></F>}
          <F label="How margin is set">
            <select className="in" value={d.method} onChange={set("method")}>
              <option value="fixed">Broker gives margin per lot (e.g. Orient)</option>
              <option value="leverage">Leverage, e.g. 1:100 (e.g. MT5)</option>
            </select>
          </F>
          {lev ? (
            <F label="Account leverage (1 : X)" hint={`Margin = lots × contract size × price ÷ ${n(d.leverage) || "X"}`}>
              <select className="in" value={LEVERAGES.includes(+d.leverage) ? d.leverage : "custom"} onChange={(e) => e.target.value !== "custom" && setD((x) => ({ ...x, leverage: +e.target.value }))}>
                {LEVERAGES.map((l) => <option key={l} value={l}>1:{l}</option>)}
                {!LEVERAGES.includes(+d.leverage) && <option value="custom">1:{d.leverage}</option>}
              </select>
            </F>
          ) : <F label="Margin per lot" hint="Set per product below"><div className="in dim" style={{ background: "var(--panel2)" }}>From broker</div></F>}
          <F label="Closing trades are matched" hint={d.match ? null : "Default for this margin method"}>
            <select className="in" value={matchOf(d)} onChange={set("match")}>
              <option value="fifo">FIFO: oldest lots first (e.g. Orient)</option>
              <option value="lifo">LIFO: newest lots first</option>
              <option value="average">Average price (e.g. MT5 netting)</option>
            </select>
            {lifoEquityWarning(d, acc, includeRealized) && (
              <small className="warn">
                Realized P&amp;L is not being added to this account's equity, so switching between FIFO and
                LIFO will move the equity figure. Tick "Add realized P&amp;L to equity" under Limits to keep it steady.
              </small>
            )}
          </F>
          <F label={`Commission per lot (${symbolFor(d.currency).trim()})`} hint="Per side. Only used where the fill carries no commission of its own.">
            <input className="in" type="number" step="0.01" placeholder="0" value={d.commission ?? ""} onChange={set("commission")} />
          </F>
          <F label="Margin call level (TNE/IM %)" hint={lev ? "MT5: 'Margin call' level" : null}><input className="in" type="number" value={d.callRatio} onChange={set("callRatio")} /></F>
          <F label="Stop-out level (TNE/IM %)" hint={lev ? "MT5: 'Stop out' level" : null}><input className="in" type="number" value={d.stopRatio} onChange={set("stopRatio")} /></F>
          <F label="Your own minimum (TNE/IM %)" hint="Set once in Your limits — it applies to every account">
            <div className="in dim" style={{ background: "var(--panel2)" }}>{minRatio}%</div>
          </F>
        </div>
      </div>
      <div className="tw">
        <table>
          <thead><tr><th className="txt">Product</th><th>Contract size</th><th>{lev ? "Leverage override" : `Margin / lot (${symbolFor(d.currency).trim()})`}</th><th>Commission / lot</th><th title="A spread stops trading when its nearer leg does, so both legs get a date.">Expires<br /><span className="faint" style={{ fontWeight: 400 }}>2nd leg for spreads</span></th><th></th></tr></thead>
          <tbody>
            {Object.keys(d.products || {}).length === 0 && <tr><td colSpan={5} className="txt faint">No products yet. They're added automatically when you upload fills, or add one below.</td></tr>}
            {Object.entries(d.products || {}).sort(([x], [y]) => x.localeCompare(y)).map(([p, sp]) => (
              <tr key={p}>
                <td className="txt"><b>{p}</b>{sp.note && <div className="faint" style={{ fontSize: 11 }}>{sp.note}</div>}</td>
                <td><input className="cell" type="number" value={sp.size ?? ""} onChange={(e) => setP(p, "size", e.target.value)} aria-label={`${p} contract size`} /></td>
                <td>{lev
                  ? <input className="cell" type="number" placeholder={`1:${d.leverage}`} value={sp.lev ?? ""} onChange={(e) => setP(p, "lev", e.target.value)} aria-label={`${p} leverage override`} />
                  : <input className={`cell ${n(sp.margin) ? "" : "need"}`} style={{ width: 96 }} type="number" placeholder="Set" value={sp.margin ?? ""} onChange={(e) => setP(p, "margin", e.target.value)} aria-label={`${p} margin per lot`} />}</td>
                <td><input className="cell" type="number" step="0.01" placeholder={n(d.commission) ? money(n(d.commission), d.currency) : "0"}
                  value={sp.comm ?? ""} onChange={(e) => setP(p, "comm", e.target.value)}
                  aria-label={`${p} commission per lot`} title="Overrides the account rate. A spread billed per leg costs twice the leg rate." /></td>
                <td>
                  <div style={{ display: "flex", gap: 4 }}>
                    <input className="cell" style={{ width: 128 }} type="date" value={sp.expiry ?? ""}
                      onChange={(e) => setP(p, "expiry", e.target.value)} aria-label={`${p} last trading day`}
                      title="Last trading day. Typed in, never worked out from an exchange calendar." />
                    <input className="cell" style={{ width: 128 }} type="date" value={sp.expiry2 ?? ""}
                      onChange={(e) => setP(p, "expiry2", e.target.value)} aria-label={`${p} second leg last trading day`}
                      title="The other leg of a spread. Whichever of the two is earlier is the deadline — it does not matter which box it goes in." />
                  </div>
                </td>
                <td>{!inUse.has(p) && <button className="btn ghost" aria-label={`Remove ${p}`} onClick={() => dropProduct(p)}>✕</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pb faint" style={{ fontSize: 11, paddingBottom: 0 }}>
        Products appear here on their own when you import fills. Add one by hand only to trade something
        before its first fill — and spell it exactly as {d.name} does, or the import will treat it as a
        second product and split the position.
      </div>
      <div className="pb" style={{ display: "flex", gap: 8 }}>
        <input className="in" placeholder={lev ? "Add symbol, e.g. XBRUSD" : "Add product, e.g. CL Dec26 - BZ Dec26 Inter-Product"}
          value={newP} onChange={(e) => setNewP(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addProduct()}
          aria-label={`Add a product to ${d.name}`} />
        <button className="btn" disabled={!newP.trim() || !!d.products?.[newP.trim()]} onClick={addProduct}>Add</button>
      </div>
      <SaveBar dirty={dirty} onSave={save} onDiscard={discard} savedNote="This account is up to date" />
    </section>
  );
}

// ---------- reset / delete data ----------
/*
 * Closing the account for good.
 *
 * Kept apart from "delete or reset data" above, and deliberately not a tidy little button
 * beside it. Those controls clear a bad upload and you carry on trading; this one ends the
 * relationship, and the two should never be one mis-click apart.
 *
 * Three gates before anything happens: read what goes and what stays, type the word, then
 * confirm. That is more friction than a delete usually deserves — which is the point, for
 * the one action in Nexus that cannot be walked back.
 */
function CloseAccountPanel({ fills, brokers }) {
  const ask = useConfirm();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const armed = typed.trim().toUpperCase() === "DELETE";

  const close = async () => {
    if (!armed) return;
    setErr(null);

    const { ok, checked } = await ask({
      title: "Delete your account and everything in it?",
      body: `Your ${fills.length} fill${fills.length === 1 ? "" : "s"}, every broker account, your limits, your funds ledger and your settings will be deleted. Any subscription is cancelled straight away.`,
      detail: "We keep the record of payments you have made, because tax law requires it. Everything else goes. This cannot be undone, and we cannot recover it for you afterwards.",
      checkbox: { label: "Download a CSV backup of my fills first", defaultChecked: true },
      confirmLabel: "Delete my account",
      tone: "danger",
    });
    if (!ok) return;

    /*
     * The backup is written before the request goes, not after it comes back. Afterwards
     * there is no session left to fetch anything with, and a backup that depends on the
     * deletion succeeding is not a backup.
     */
    if (checked && fills.length) downloadBackup(fills, brokers, "all");

    setBusy(true);
    try {
      const r = await fetch("/api/account", {
        method: "DELETE", headers: await authHeader(), body: JSON.stringify({ confirm: "DELETE" }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || "Could not delete your account.");

      /*
       * Signed out from this browser too. The account is banned server-side so the token
       * is already worthless, but leaving a dead session in localStorage means the next
       * page load spends a moment pretending to be signed in to nothing.
       */
      await auth.signOut();
      window.location.href = "/";
    } catch (e) { setErr(e.message); setBusy(false); }
  };

  return (
    <section className="panel reset">
      <div className="ph">
        <h2>Close your account</h2>
        <span className="faint" style={{ fontSize: 11 }}>Permanent. Not the same as cancelling.</span>
      </div>
      <div className="pb fg">
        <p className="dim" style={{ fontSize: 12, margin: 0 }}>
          <b>Deleted:</b> every fill, every broker account, your limits, prices, scenario settings
          and funds ledger, any notes we hold about you, and the record of emails we have sent you.
        </p>
        <p className="dim" style={{ fontSize: 12, margin: 0 }}>
          {/* Said plainly and up front rather than buried in a policy. Somebody asking to be
              erased is entitled to know what survives and why, before they decide. */}
          <b>Kept:</b> the record of payments you have made. Tax rules require us to hold it,
          and it is what lets us answer your bank if a charge is ever disputed. It contains
          what you paid and when — no trades, and nothing from your book.
        </p>
        <p className="dim" style={{ fontSize: 12, margin: 0 }}>
          If you only want to stop paying, cancel your subscription instead — your data stays
          and you can come back to it.
        </p>
        <div className="sep" style={{ margin: "4px 0" }} />
        <F label="Type DELETE to confirm" hint="Case-insensitive. Nothing happens until you press the button.">
          <input className="in" value={typed} onChange={(e) => { setTyped(e.target.value); setErr(null); }}
            placeholder="DELETE" autoComplete="off" spellCheck={false} />
        </F>
        {err && <div className="signin-err">{err}</div>}
        <button className="btn danger" disabled={!armed || busy} onClick={close}>
          {busy ? "Deleting…" : "Delete my account"}
        </button>
      </div>
    </section>
  );
}

function ResetPanel({ settings, setSettings, fills, reloadFills }) {
  const ask = useConfirm();
  const brokers = settings.brokers;
  const [bid, setBid] = useState(brokers[0]?.id || "");
  const [msg, setMsg] = useState(null);
  const b = brokers.find((x) => x.id === bid);
  const mine = fills.filter((f) => f.broker === bid);
  const done = (t) => setMsg(["ok", t]);
  const delBroker = async () => {
    if (await safeDelete({ fills: mine, brokers, label: bid, what: `all ${mine.length} ${b?.name} fills`, run: () => db.deleteBrokerFills(bid), ask })) { await reloadFills(); done(`Deleted ${b?.name}'s fills. Its settings are kept, so you can re-upload.`); }
  };
  const delAll = async () => {
    if (await safeDelete({ fills, brokers, label: "all", what: `all ${fills.length} fills across every broker`, run: () => db.deleteAllFills(), ask })) { await reloadFills(); done("Deleted all fills. Broker settings are kept."); }
  };
  const resetSettings = async () => {
    if (fills.length) { setMsg(["bad", "Delete the fills first. Otherwise accounts would be recreated from them with default settings."]); return; }
    const { ok } = await ask({
      title: "Reset every setting to the defaults?",
      body: "Broker accounts, capital, margins per lot, contract sizes, your limits, prices, scenario moves and the funds ledger all go back to how they started.",
      detail: "There are no fills stored, so no trade history is affected. This cannot be undone.",
      confirmLabel: "Reset everything", tone: "danger",
    });
    if (!ok) return;
    setSettings(migrate(null)); done("Settings reset to defaults.");
  };
  return (
    <section className="panel reset">
      <div className="ph"><h2>Delete or reset data</h2><span className="faint" style={{ fontSize: 11 }}>For a wrong upload. A backup download is offered first.</span></div>
      <div className="pb fg">
        <F label="Delete one broker's fills" hint={`${mine.length} fill${mine.length === 1 ? "" : "s"} stored. Settings and funds for this broker are kept.`}>
          <div style={{ display: "flex", gap: 6 }}>
            <select className="in" value={bid} onChange={(e) => { setBid(e.target.value); setMsg(null); }}>{brokers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
            <button className="btn danger" style={{ whiteSpace: "nowrap" }} disabled={!mine.length} onClick={delBroker}>Delete fills</button>
          </div>
        </F>
        <div className="sep" style={{ margin: "4px 0" }} />
        <button className="btn ghost red" disabled={!fills.length} onClick={delAll}>Delete all fills ({fills.length})</button>
        <button className="btn ghost red" onClick={resetSettings}>Reset settings to defaults</button>
        {msg && <div className={msg[0]} style={{ fontSize: 12 }}>{msg[1]}</div>}
      </div>
    </section>
  );
}

/*
 * Daily broker statements: drop in the zips, type the password once, see what's inside.
 *
 * Opened entirely in this browser (src/lib/statements.js). The password lives in a ref for
 * as long as the page is open — not in state that gets saved, not in localStorage, never
 * sent anywhere — and the statements themselves are held in memory only.
 *
 * Read-only by design: nothing here posts to the ledger, the marks or the equity tally.
 * Reconciling these figures against the book is the next step, and when it comes it will
 * propose, never post.
 */
export function StatementsPanel({ fills = [], onChanged }) {
  const [list, setList] = useState([]);
  const listRef = useRef([]);
  const [pending, setPending] = useState([]);       // zips waiting on a password
  const [askPw, setAskPw] = useState(null);          // null | "needs" | "wrong"
  const [pwInput, setPwInput] = useState("");
  const pw = useRef("");
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [shown, setShown] = useState(null);          // "<checksum>|<file name>" of the CSV on screen
  const fileRef = useRef(null);
  const folderRef = useRef(null);
  const monthlyRef = useRef(null);
  // The Gmail access token, for this page only: never stored, gone when the tab closes.
  const gToken = useRef("");
  const [gBusy, setGBusy] = useState(false);
  const plural = (k, w) => `${k} ${w}${k === 1 ? "" : "s"}`;
  // Whether statements are being kept: null while loading, then ["ok" | "warn" | "bad", text].
  const [keep, setKeep] = useState(null);
  const NO_TABLE = "Statements can't be saved yet: the statements table hasn't been added to the database (supabase/migrations/0013_statements.sql). What you open now is shown but not kept.";

  // The statements kept from earlier visits, read back on every visit.
  useEffect(() => {
    let live = true;
    db.loadStatements()
      .then((rows) => {
        if (!live) return;
        const { all } = mergeStatements(listRef.current, rows.map(fromStored));
        listRef.current = all;
        setList(all);
        setKeep(["ok", rows.length ? `${plural(rows.length, "saved statement")} loaded` : null]);
      })
      .catch((e) => { if (live) setKeep(e.code === "NO_TABLE" ? ["warn", NO_TABLE] : ["bad", `Saved statements couldn't be loaded: ${e.message}`]); });
    return () => { live = false; };
  }, []);

  // Keep what was just opened. Never fatal: a statement that didn't save is still on screen, and
  // the message says so.
  const keepOpened = async (added) => {
    if (!added.length) return;
    try {
      await db.saveStatements(added.map(toStored));
      setKeep(["ok", `${plural(added.length, "statement")} saved`]);
      onChanged?.();
    } catch (e) {
      setKeep(e.code === "NO_TABLE" ? ["warn", NO_TABLE] : ["bad", `Opened, but not saved: ${e.message}`]);
    }
  };

  // Deleting is for good, so it asks. The zip on the trader's computer is untouched.
  const removeStatement = async (st) => {
    const typed = window.prompt(`Delete the ${fmtDate(st.date)} statement (${st.zipName}) from RAMP?\n\nThe book's figures come from these statements, so this changes them. Your own copy of the zip is not affected.\n\nType DELETE to confirm.`);
    if (typed === null) return;
    if (typed.trim() !== "DELETE") { setKeep(["warn", "Not deleted — type DELETE to confirm."]); return; }
    try { await db.deleteStatement(st.checksum); }
    catch (e) { if (e.code !== "NO_TABLE") { setKeep(["bad", `Couldn't delete it: ${e.message}`]); return; } }
    listRef.current = listRef.current.filter((x) => x.checksum !== st.checksum);
    setList(listRef.current);
    if (shown?.startsWith(st.checksum)) setShown(null);
    onChanged?.();
  };

  const openAll = async (files, password) => {
    setBusy(true);
    const opened = [], locked = [], problems = [];
    let notMonthly = 0;
    let wrong = false;
    for (const f of files) {
      try { opened.push(/\.pdf$/i.test(f.name) ? await openMonthlyPdf(f, password) : await openStatementZip(f, password)); }
      catch (e) {
        if (e.code === "NEEDS_PASSWORD" || e.code === "BAD_PASSWORD") { locked.push(f); wrong = wrong || e.code === "BAD_PASSWORD"; }
        else if (e.code === "NOT_MONTHLY") notMonthly++;
        else problems.push(e.message);
      }
    }
    // Merged against a ref, not inside a state updater: the updater runs later, and the
    // counts reported below have to be the ones that actually happened.
    const { all, added, repeated } = mergeStatements(listRef.current, opened);
    listRef.current = all;
    setList(all);
    if (wrong) pw.current = "";
    setPending(locked);
    setAskPw(locked.length ? (wrong ? "wrong" : "needs") : null);
    const parts = [];
    if (added.length) parts.push(`Opened ${plural(added.length, "statement")}`);
    if (repeated.length) parts.push(`${plural(repeated.length, "statement")} already open — skipped`);
    if (notMonthly) parts.push(`${plural(notMonthly, "PDF")} that aren't monthly statements passed over`);
    if (problems.length) parts.push(problems.join(" · "));
    setMsg(parts.length ? [problems.length ? "bad" : "ok", parts.join(" · ")] : null);
    setBusy(false);
    await keepOpened(added);
  };

  /*
   * The same statements, fetched from Gmail instead of chosen by hand.
   *
   * Read only, and nothing in the mailbox is touched: no delete, no archive, no label, no forward.
   * The zips come down still encrypted and go straight into openAll(), which is the same path a
   * dropped file takes — so the password is still typed here, still held only in memory, and the
   * checksum still decides what is already open. Fetching a statement twice costs a download and
   * changes nothing.
   */
  const fromGmail = async () => {
    setGBusy(true);
    setMsg(null);
    try {
      if (!googleConfigured()) throw Object.assign(new Error("Google isn't set up for this deployment yet."), { code: "NO_CLIENT_ID" });
      if (!gToken.current) gToken.current = await requestGmailToken(GMAIL_SCOPE);

      // Only ask for what is not already here: the newest statement kept is where to start from.
      // A day back, because a statement arrives the morning after the day it covers.
      const newest = listRef.current.map((s) => s.date).filter(Boolean).sort().pop();
      const since = newest ? new Date(Date.parse(`${newest}T00:00:00Z`) + 86400000).toISOString().slice(0, 10) : null;

      const ids = await listMessageIds(gToken.current, statementQuery(since ? { since } : {}));
      if (!ids.length) { setMsg(["ok", "Nothing new in Gmail."]); return; }
      const heads = await messageHeads(gToken.current, ids);
      const take = wantedMessages(heads);
      if (!take.length) { setMsg(["ok", "Nothing new in Gmail."]); return; }

      const files = [];
      for (const m of take) for (const att of m.attachments) files.push(await fetchAttachment(gToken.current, m.id, att));
      setGBusy(false);
      await openAll(files, pw.current);
    } catch (e) {
      // A token that has expired or been withdrawn: forget it so the next press signs in again.
      if (e.code === "GMAIL_AUTH") gToken.current = "";
      if (e.code !== "CANCELLED") setMsg(["bad", e.message]);
      setGBusy(false);
    }
  };

  // Zips only; anything else in a folder (the broker's other attachments, say) is passed over quietly.
  const load = (fileList) => {
    const files = [...(fileList || [])];
    // Daily zips, and monthly statement PDFs (a PDF that isn't one says so when opened).
    const zips = files.filter((f) => /\.(zip|pdf)$/i.test(f.name));
    if (fileRef.current) fileRef.current.value = "";
    if (folderRef.current) folderRef.current.value = "";
    if (!zips.length) { setBusy(false); setMsg(["bad", files.length ? "No statement .zip or monthly .pdf files found in what you chose." : "Choose the statement .zip files your broker sends, or a monthly statement .pdf."]); return; }
    openAll(zips, pw.current);
  };
  // A drop can hold folders. Walk them; fall back to plain files where the browser can't.
  const drop = async (dt) => {
    const entries = [...(dt.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length) { load(dt.files); return; }
    setBusy(true);
    try { load(await filesFromEntries(entries)); }
    catch (e) { setMsg(["bad", `Couldn't read what was dropped: ${e.message}`]); setBusy(false); }
  };

  const submitPw = (e) => {
    e.preventDefault();
    if (!pwInput) return;
    pw.current = pwInput;
    setPwInput("");
    openAll(pending, pw.current);
  };

  const openPdf = (blob) => {
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };

  const csvRows = (text) => Papa.parse(text, { skipEmptyLines: true }).data;
  // A statement is checked to the cent, so it is shown to the cent.
  const cents = (v, cur = "USD") => (v < 0 ? "-" : "") + symbolFor(cur) + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  /*
   * Each statement's Financial Summary, read strictly (src/lib/orient.js): the main account's
   * headline figures, and every place Orient's own arithmetic doesn't add up. A file that
   * can't be read says why instead of showing a figure.
   */
  const summaries = useMemo(() => new Map(list.map((st) => {
    const f = st.files.find((x) => x.kind === "csv" && isFinancialSummary(x.name));
    if (!f) return [st.checksum, null];
    const { accounts, problems } = readFinancialSummary(Papa.parse(f.text, { skipEmptyLines: true }).data);
    const main = mainAccount(accounts);
    const failed = [...accounts.flatMap((a) => checkAccount(a).map((c) => ({ ...c, label: `${a.no}: ${c.label}` }))), ...checkFamily(accounts)];
    // Open positions, and the two files checked against each other.
    const op = st.files.find((x) => x.kind === "csv" && isOpenPosition(x.name));
    const pos = op ? readOpenPositions(Papa.parse(op.text, { skipEmptyLines: true }).data) : null;
    if (pos && !pos.problems.length && accounts.length) failed.push(...checkPositionsAgainstSummary(pos.lots, accounts));
    const positions = pos && !pos.problems.length ? positionsOf(pos.lots) : null;
    // The day's trades, for rebuilding spreads from the trade history (src/lib/spreadHistory.js).
    const tf = st.files.find((x) => x.kind === "csv" && isTradeConfirmation(x.name));
    const tc = tf ? readTradeConfirmations(Papa.parse(tf.text, { skipEmptyLines: true }).data) : null;
    return [st.checksum, { accounts, problems: [...problems, ...(pos?.problems || []), ...(tc?.problems || [])], main, failed, positions, lots: positions ? pos.lots : null, trades: tc?.trades || [], spreads: positions ? spreadsFromLots(pos.lots) : null }];
  })), [list]);

  /*
   * Spreads as the trader traded them, rebuilt from every Trade Confirmation opened or kept, each
   * trade once. A statement shows them only when the rebuilt legs are exactly the lots Orient
   * shows open that day — otherwise the history is incomplete and the leg view stays.
   */
  const history = useMemo(() => {
    const trades = uniqueTrades(list.map((st) => summaries.get(st.checksum)?.trades || []));
    // Orient's realised P/L per account per day, each day once (the sub-account's and the group's zips repeat it).
    const pl = new Map();
    for (const st of list) for (const a of summaries.get(st.checksum)?.accounts || []) if (st.date && !pl.has(`${a.no}|${st.date}`)) pl.set(`${a.no}|${st.date}`, { no: a.no, date: st.date, pl: a.pl });
    const plTo = (date) => { const o = {}; for (const v of pl.values()) if (v.date <= date) o[v.no] = (o[v.no] || 0) + v.pl; return o; };
    return { trades, plTo, first: trades[0]?.date || null };
  }, [list, summaries]);
  /*
   * Monthly statements: read from the text kept when the PDF was opened (src/lib/monthly.js),
   * Orient's own sums checked, and the month tied to the daily statements for the same account.
   */
  const monthlies = useMemo(() => {
    const dailies = list.filter((st) => !isMonthly(st)).map((st) => ({ date: st.date, accounts: summaries.get(st.checksum)?.accounts || [], lots: summaries.get(st.checksum)?.lots || null }));
    const read = list.filter(isMonthly).map((st) => {
      try {
        const lines = restoreLines(JSON.parse(st.files.find((f) => f.name === MONTHLY_FILE).text));
        if (isGstInvoice(lines)) { const g = readGstInvoice(lines); return { st, gst: g, month: g.month, problems: g.problems }; }
        const m = readMonthlyStatement(lines);
        return { st, m, month: m.month, problems: m.problems };
      } catch (e) { return { st, month: null, problems: [`Couldn't read it: ${e.message}`] }; }
    });
    const statements = read.filter((x) => x.m && !x.problems.length).map((x) => x.m);
    const family = checkMonthlyFamily(statements);
    const rows = read.map((x) => (x.gst
      ? { ...x, failed: x.problems.length ? [] : checkGst(x.gst), tie: x.problems.length ? null : tieGst(x.gst, statements, dailies) }
      : { ...x, failed: x.problems.length ? [] : checkMonthly(x.m), tie: x.problems.length ? null : tieToDaily(x.m, dailies) }));
    /*
     * A month at a time, newest first. Month end brings four documents — the group's statement,
     * one per sub-account, the group's GST invoice — so each month says how many are in, and
     * whether the group's figures are its sub-accounts' added up.
     */
    const months = [...new Set(rows.map((r) => r.month || "?"))].sort().reverse();
    return months.map((month) => {
      const mine = rows.filter((r) => (r.month || "?") === month)
        .sort((a, b) => (a.gst ? 1 : 0) - (b.gst ? 1 : 0) || String(a.m?.account || "").length - String(b.m?.account || "").length || String(a.m?.account).localeCompare(String(b.m?.account)));
      const fam = family.find((f) => f.month === month);
      const groups = new Set(mine.filter((r) => r.m && r.m.account?.length <= 6).map((r) => r.m.account));
      const subsSeen = new Set([...(fam?.subs || []), ...list.flatMap((st) => (summaries.get(st.checksum)?.accounts || []).map((a) => a.no)).filter((no) => [...groups].some((g) => no !== g && no.startsWith(g)))]);
      const expected = groups.size ? groups.size + subsSeen.size + 1 : null;
      return { month, rows: mine, family: fam, have: mine.length, expected };
    });
  }, [list, summaries]);
  /*
   * The trader's TT fills (RAMP's book) against Orient's Trade Confirmations, lot by lot
   * (src/lib/fillMatch.js). Days count as covered on Orient's side when a daily statement for the
   * account is open, trades or not.
   */
  const fillCheck = useMemo(() => {
    if (!history.trades.length || !fills.length) return null;
    const days = {};
    for (const st of list) {
      if (isMonthly(st) || !st.date) continue;
      for (const a of summaries.get(st.checksum)?.accounts || []) (days[a.no] ||= new Set()).add(st.date.replaceAll("-", ""));
    }
    return matchFills(fills, history.trades, days);
  }, [fills, history, list, summaries]);
  /*
   * The daily statements as a tree: a block per date, the group's statement at its head and the
   * sub-accounts' beneath it. Positions are shown once, on the sub-account that holds them, not
   * repeated on the group. The newest day is open; older days fold to their head row.
   */
  const [openDays, setOpenDays] = useState(null); // null: only the newest day open
  const [openFiles, setOpenFiles] = useState(() => new Set()); // statements whose files are listed
  const [showFillCheck, setShowFillCheck] = useState(false);
  const dailyRows = useMemo(() => {
    const daily = list.filter((st) => !isMonthly(st));
    const dates = [...new Set(daily.map((st) => st.date || ""))].sort().reverse();
    const out = [];
    dates.forEach((date, i) => {
      const mine = daily.filter((st) => (st.date || "") === date);
      /*
       * Worked out per day from the numbers actually on that day's statements, rather than from
       * the shape of one of them: a daily zip writes a sub-account in full ("1003050011") and a
       * monthly one writes it short ("0011"), so no rule about the number on its own gets both
       * right (src/lib/orient.js).
       */
      const groupNo = groupAccountOf(mine.map((st) => st.account));
      const isGroupSt = (st) => groupNo !== null && plainAccount(st.account) === groupNo;
      const groups = mine.filter(isGroupSt);
      const subs = mine.filter((st) => !isGroupSt(st)).sort((a, b) => String(a.account).localeCompare(String(b.account)));
      const open = openDays ? openDays.has(date) : i === 0;
      const holders = subs.filter((st) => summaries.get(st.checksum)?.positions?.length).map((st) => st.account);
      if (groups.length) groups.forEach((st, j) => out.push({ kind: "group", st, date, open, subs: subs.length, first: j === 0, posElsewhere: holders.length ? holders.join(", ") : null }));
      else out.push({ kind: "nogroup", date, open, subs: subs.length });
      if (open) subs.forEach((st) => out.push({ kind: "sub", st, date }));
    });
    return out;
  }, [list, summaries, openDays]);
  const newestDay = dailyRows[0]?.date ?? null;
  const toggleDay = (date) => setOpenDays((prev) => {
    const next = new Set(prev ?? (newestDay !== null ? [newestDay] : []));
    if (next.has(date)) next.delete(date); else next.add(date);
    return next;
  });
  const historyFor = (st, sm) => {
    if (!sm?.lots?.length || !st.date) return null;
    const accts = new Set(sm.lots.map((l) => l.account));
    const trades = history.trades.filter((t) => accts.has(t.account));
    if (!trades.length) return { ok: false, why: "No Trade Confirmations opened for this account yet." };
    const chk = checkHistory(spreadBook(trades, st.date.replaceAll("-", "")), sm.lots, history.plTo(st.date));
    const mine = (o) => Object.entries(o).filter(([k]) => accts.has(k)).reduce((t, [, v]) => t + v, 0);
    return {
      ok: chk.legsMatch, chk, since: trades[0].date,
      positions: chk.positions.filter((p) => accts.has(p.account)),
      bookUpl: mine(chk.bookUpl), orientUpl: mine(chk.orientUpl), gap: +mine(chk.pnlGap).toFixed(2),
      why: chk.legsMatch ? null : (() => {
        /*
         * Which days' trades are missing. Orient's open lots carry the date each was traded; a lot
         * from a day with no Trade Confirmation open is that day missing. Only when none is
         * found does it point further back.
         */
        const have = new Set(trades.map((t) => t.date));
        const gaps = [...new Set(sm.lots.map((l) => l.tradeDate).filter((d) => d && d <= st.date.replaceAll("-", "") && !have.has(d)))].sort();
        const fmt = (d) => d.replace(/(\d{4})(\d{2})(\d{2})/, "$3/$2/$1");
        const diff = chk.mismatches.map((m) => `${m.contract.split("|").slice(1).join(" ")}: trades ${m.book}, Orient ${m.orient}`).join("; ");
        return gaps.length
          ? `Orient's open lots include trades from ${gaps.map(fmt).join(", ")}, and no Trade Confirmation for ${gaps.length === 1 ? "that day" : "those days"} is open (${diff}). Open ${gaps.length === 1 ? "that day's statement" : "those days' statements"}.`
          : `The trades opened so far don't add up to Orient's open lots (${diff}). A day's statement is missing — or, if the account wasn't flat on ${fmt(trades[0].date)}, open the statements from before then.`;
      })(),
    };
  };
  const carry = useMemo(() => checkCarryOver(list.map((st) => ({ date: st.date, accounts: summaries.get(st.checksum)?.accounts || [] }))), [list, summaries]);
  const read = list.filter((st) => summaries.get(st.checksum)?.accounts.length);
  const fmtDate = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" }) : "Date not in the file name");

  return (
    <section className="panel">
      <div className="ph"><h2>Orient statements<span className="dim">Upload each morning's daily zips, and the month-end PDFs. The book's cash, prices and margin come from these.</span></h2><span className="faint" style={{ fontSize: 11 }}>{isRemote ? "Saved to your RAMP account" : "Kept in this browser only"} · CSV files only, PDFs aren't kept</span></div>
      <div className="pb fg">
        <input ref={fileRef} type="file" accept=".zip,.pdf" multiple hidden onChange={(e) => load(e.target.files)} />
        {/* A whole folder, sub-folders included: one folder per day is how statements tend to be saved. */}
        <input ref={folderRef} type="file" webkitdirectory="" directory="" multiple hidden onChange={(e) => load(e.target.files)} />
        <input ref={monthlyRef} type="file" accept=".pdf,application/pdf" multiple hidden onChange={(e) => load(e.target.files)} />
        <div className={`drop ${over ? "over" : ""}`} role="button" tabIndex={0}
          onClick={() => fileRef.current?.click()} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && fileRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); drop(e.dataTransfer); }}>
          <b>{busy ? "Opening…" : "Drop statement zips, monthly PDFs or folders here"}</b>{!busy && " or click to choose them"}<br />
          <span className="faint" style={{ fontSize: 11 }}>A folder per day is fine — drop the folder that holds them all · password-protected zips and PDFs are fine · the same file twice is skipped</span>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button className="btn ghost" disabled={busy} onClick={() => fileRef.current?.click()}>Upload daily statements (zips)</button>
          <button className="btn ghost" disabled={busy} onClick={() => folderRef.current?.click()}>Choose a folder of daily statements</button>
          <button className="btn ghost" disabled={busy} onClick={() => monthlyRef.current?.click()} title="Orient's month-end PDFs: each sub-account, the group, and the GST invoice. Password-protected is fine.">Upload monthly statements (PDFs)</button>
          {googleConfigured() && (
            <button className="btn ghost" disabled={busy || gBusy} onClick={fromGmail}
              title="Reads only Orient's statement mail, and only to download the zips. Nothing in your mailbox is changed, moved or deleted.">
              {gBusy ? "Fetching from Gmail…" : "Get from Gmail"}
            </button>
          )}
        </div>
        {googleConfigured() && (
          <div className="faint" style={{ fontSize: 11 }}>
            Gmail is read only: RAMP downloads Orient's statement zips and changes nothing in your mailbox. The zips open here, with the password you type, exactly as a dropped file does.
          </div>
        )}

        {askPw && (
          <form onSubmit={submitPw}>
            <F label={askPw === "wrong" ? "That password didn't open it — try again" : `Password for ${plural(pending.length, "statement")}`}
              hint="Kept in this page's memory only, until you close or reload it. Never sent or saved.">
              <div style={{ display: "flex", gap: 8 }}>
                <input type="password" autoComplete="off" spellCheck={false} value={pwInput} onChange={(e) => setPwInput(e.target.value)} autoFocus aria-label="Statement password" />
                <button className="btn" disabled={!pwInput || busy}>Open</button>
                <button type="button" className="btn ghost" onClick={() => { setPending([]); setAskPw(null); setPwInput(""); }}>Cancel</button>
              </div>
            </F>
          </form>
        )}
        {msg && <div className={msg[0]}>{msg[1]}</div>}
        {keep && keep[1] && <div className={keep[0]} style={{ fontSize: 12 }}>{keep[1]}</div>}

        {monthlies.length > 0 && (
          <div className="tw" style={{ marginBottom: 12 }}>
            <table>
              <thead><tr><th className="txt">Month end</th><th className="txt">Account</th><th>Closing balance</th><th>Total equity</th><th>Margin excess</th><th>Realised P&L</th><th>Unrealised</th><th className="txt">Orient's sums</th><th className="txt">Against the other statements</th><th></th></tr></thead>
              <tbody>
                {monthlies.map((mo) => (
                  <React.Fragment key={mo.month}>
                    <tr className="legs-head">
                      <td className="txt" colSpan={10}>
                        <b>{mo.month !== "?" ? new Date(`${mo.month}-15T12:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" }) : "Month not read"}</b>
                        {mo.expected && <span className={mo.have >= mo.expected ? "ok" : "warn"}> · {mo.have} of {mo.expected} month-end documents</span>}
                        {mo.family?.subs.length > 0 && (mo.family.failed.length
                          ? <span className="warn" title={mo.family.failed.map((c) => `${c.label}: ${c.got.toFixed(2)} vs ${c.want.toFixed(2)}`).join("\n")}> · group is not its sub-accounts added up ({mo.family.failed.length})</span>
                          : <span className="ok"> · group = its sub-accounts added up</span>)}
                      </td>
                    </tr>
                    {mo.rows.map(({ st, m, gst, problems: pr, failed, tie }) => {
                      const s2 = m?.summary || {};
                      const tieBad = tie ? tie.lines.filter((l) => !l.ok) : [];
                      const tieTitle = tie ? [...tie.lines.map((l) => `${l.ok ? "✓" : "✗"} ${l.label}${l.ok || l.got === null ? "" : `: ${l.got.toFixed(2)} vs ${l.want?.toFixed?.(2)}`}${l.note ? ` — ${l.note}` : ""}`), ...(tie.missing ? [tie.missing] : [])].join("\n") : undefined;
                      const feeTot = (re) => (gst ? gst.fees.filter((f) => re.test(f.type)).reduce((t, f) => t + f.amount, 0) : 0);
                      const tKey = `trades|${st.checksum}`, tOpen = openFiles.has(tKey);
                      const vs = tOpen && m?.deals?.length ? dealsAgainstFills(m, fills) : null;
                      return (
                        <React.Fragment key={st.checksum}>
                        <tr>
                          <td className="txt">{gst ? "GST invoice" : "Statement"}<div className="faint" style={{ fontSize: 10 }}>{st.zipName}</div>
                            {m?.deals?.length > 0 && (
                              <button className="btn ghost" style={{ padding: "0 8px", fontSize: 11, marginTop: 2 }} aria-expanded={tOpen}
                                onClick={() => setOpenFiles((o) => { const n2 = new Set(o); if (n2.has(tKey)) n2.delete(tKey); else n2.add(tKey); return n2; })}>
                                {m.deals.length} trade lines {tOpen ? "▾" : "▸"}
                              </button>
                            )}
                          </td>
                          <td className="txt">{st.account || "—"}</td>
                          {pr.length ? <td colSpan={7} className="txt bad">{pr.join(" · ")}</td>
                            : gst ? <>
                              <td className="txt" colSpan={5}>Fees: commission {cents(feeTot(/^commission/i))} · exchange {cents(feeTot(/^exchange/i))} · NFA {cents(feeTot(/^nfa/i))} · bank {cents(feeTot(/bank/i))}{gst.invoice && <span className="faint"> · {gst.invoice}</span>}</td>
                              <td className={`txt ${failed.length ? "warn" : "ok"}`} title={failed.map((c) => `${c.label}: shows ${c.got.toFixed(2)}, adds up to ${c.want.toFixed(2)}`).join("\n") || undefined}>{failed.length ? `${failed.length} don't add up` : "Add up"}</td>
                              <td className={`txt ${!tie?.lines.length ? "faint" : tieBad.length ? "warn" : "ok"}`} title={tieTitle}>{!tie?.lines.length ? tie?.missing : tieBad.length ? `${tieBad.length} of ${tie.lines.length} don't tie` : `All ${tie.lines.length} tie`}{tie?.lines.length && tie.missing ? <span className="faint"> · some days missing</span> : null}</td>
                            </> : <>
                              <td>{cents(s2.ending)}</td><td>{cents(s2.totalEquity)}</td><td className={s2.excess < 0 ? "bad" : ""}>{cents(s2.excess)}</td>
                              <td>{cents(s2.foRealized)}</td><td>{cents(s2.foUnrealized)}</td>
                              <td className={`txt ${failed.length ? "warn" : "ok"}`} title={failed.map((c) => `${c.label}: shows ${c.got?.toFixed?.(2)}, adds up to ${c.want.toFixed(2)}`).join("\n") || undefined}>{failed.length ? `${failed.length} don't add up` : "Add up"}</td>
                              <td className={`txt ${!tie?.lines.length ? "faint" : tieBad.length ? "warn" : "ok"}`} title={tieTitle}>{!tie?.lines.length ? tie?.missing : tieBad.length ? `${tieBad.length} of ${tie.lines.length} don't tie` : `All ${tie.lines.length} tie`}{tie?.lines.length && tie.missing ? <span className="faint"> · some days missing</span> : null}</td>
                            </>}
                          <td><button className="btn ghost faint" style={{ padding: "0 6px", fontSize: 11 }} onClick={() => removeStatement(st)} title="Asks you to type DELETE first">Delete…</button></td>
                        </tr>
                        {vs && (
                          <tr>
                            <td colSpan={10} className="txt">
                              <div style={{ fontSize: 12, margin: "4px 0 6px" }}>
                                <b>Every trade on this statement</b>
                                {vs.lots ? <span className={vs.matched === vs.lots ? "ok" : "warn"}> · {vs.matched} of {vs.lots} lots match your TT fills</span> : <span className="faint"> · no TT fills in RAMP for these days to compare with</span>}
                                {vs.extra.length > 0 && <span className="warn"> · {plural(vs.extra.length, "TT fill lot")} this month not on the statement</span>}
                                <span className="faint"> · open at month end = still open on {fmtDate(m.date)}</span>
                              </div>
                              <table className="postable">
                                <thead><tr><th className="txt">Trade date</th><th className="txt">Sub-account</th><th className="txt">Contract</th><th>Bought</th><th>Sold</th><th>Price</th><th className="txt">At month end</th><th>Unrealised</th><th className="txt">Your TT fills</th></tr></thead>
                                <tbody>
                                  {vs.lines.map((d, i) => (
                                    <tr key={i}>
                                      <td className="txt">{new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" })}</td>
                                      <td className="txt">{d.account ? d.account.slice(-4) : "—"}</td>
                                      <td className="txt">{d.code} {d.month ? new Date(`${d.month.slice(0, 4)}-${d.month.slice(4)}-15T12:00:00`).toLocaleDateString("en-US", { month: "short" }) + d.month.slice(2, 4) : ""}</td>
                                      <td>{d.buy || ""}</td><td>{d.sell || ""}</td>
                                      <td>{d.price}</td>
                                      <td className="txt">{d.status === "open" ? "Open" : "Closed"}</td>
                                      <td className={d.upl === null ? "faint" : d.upl < 0 ? "bad" : "ok"}>{d.upl === null ? "" : cents(d.upl)}</td>
                                      <td className={`txt ${!d.compared ? "faint" : d.matched === d.lots ? "ok" : "warn"}`}>{!d.compared ? "not in RAMP's dates" : d.matched === d.lots ? "✓ matched" : d.matched === 0 ? "not in your fills" : `${d.lots - d.matched} of ${d.lots} not in your fills`}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                              {vs.extra.length > 0 && (
                                <div className="warn" style={{ fontSize: 11, marginTop: 4 }}>In your TT fills but not on this statement: {vs.extra.slice(0, 8).map((x) => `${x.contract} ${x.side === "B" ? "bought" : "sold"} at ${x.price} (${new Date(x.ts).toLocaleDateString(undefined, { day: "numeric", month: "short" })})`).join(" · ")}{vs.extra.length > 8 ? ` · +${vs.extra.length - 8} more` : ""}</div>
                              )}
                            </td>
                          </tr>
                        )}
                        </React.Fragment>
                      );
                    })}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {fillCheck && (() => {
          const fd = (d) => d.replace(/(\d{4})(\d{2})(\d{2})/, "$3/$2/$1");
          const issues = fillCheck.missing.length + fillCheck.extra.length;
          return (
            <div style={{ marginBottom: 12 }}>
              <div className={issues ? "warn" : "ok"} style={{ fontSize: 12, marginBottom: 4 }}>
                <b>Your TT fills against Orient's trade confirmations:</b> {fillCheck.matched} lot{fillCheck.matched === 1 ? "" : "s"} matched
                {fillCheck.missing.length > 0 && ` · ${fillCheck.missing.length} Orient booked that RAMP doesn't have`}
                {fillCheck.extra.length > 0 && ` · ${fillCheck.extra.length} in RAMP that Orient didn't book`}
                {!issues && fillCheck.days.length > 0 && " · every lot ties, both ways"}
                {!fillCheck.days.length && <span className="faint"> · no days yet where both TT fills and Orient statements are open</span>}
                {fillCheck.offsetHours !== null && <span className="faint" title="Read from the fills themselves: the hours between TT's time and Orient's for lots that could only be each other."> · Orient's clock is TT's {fillCheck.offsetHours >= 0 ? "+" : ""}{fillCheck.offsetHours}h</span>}
              </div>
              {fillCheck.days.length > 0 && <button className="btn ghost" style={{ padding: "0 8px", fontSize: 11, marginBottom: 4 }} aria-expanded={showFillCheck} onClick={() => setShowFillCheck((v) => !v)}>{showFillCheck ? "Hide the comparison ▾" : "Show the comparison, day by day ▸"}</button>}
              {showFillCheck && fillCheck.days.length > 0 && (
                <div className="tw">
                  <table className="postable">
                    <thead><tr><th className="txt">Orient trade date</th><th className="txt">Account</th><th>Orient lots</th><th>Matched</th><th>Missing from RAMP</th><th>Not at Orient</th></tr></thead>
                    <tbody>
                      {fillCheck.days.map((d) => (
                        <tr key={`${d.account}|${d.date}`}>
                          <td className="txt">{fd(d.date)}</td><td className="txt">{d.account.slice(-4)}</td><td>{d.orient}</td><td>{d.matched}</td>
                          <td className={d.missing ? "bad" : "faint"}>{d.missing || "—"}</td><td className={d.extra ? "bad" : "faint"}>{d.extra || "—"}</td>
                        </tr>
                      ))}
                      {[...fillCheck.missing.map((x) => ({ k: `m|${x.tradeId}`, t: `Missing from RAMP: ${fd(x.date)} ${x.time ? `(${x.time.split(" ")[1] || x.time} Orient) ` : ""}${x.contract.replace(/ (\d{4})(\d{2})$/, " $2/$1")} ${x.side === "B" ? "bought" : "sold"} at ${x.price} — Orient trade ${x.tradeId}` })),
                         ...fillCheck.extra.map((x) => ({ k: `e|${x.ref}`, t: `Not at Orient: ${new Date(x.ts).toLocaleString()} ${x.product} ${x.side === "B" ? "bought" : "sold"} at ${x.price} — RAMP fill ${String(x.ref).split("|")[0]} (stored twice, or on the wrong account?)` }))]
                        .slice(0, 25).map((x) => <tr key={x.k}><td className="txt bad" colSpan={6} style={{ whiteSpace: "normal" }}>{x.t}</td></tr>)}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })()}

        {list.some((st) => !isMonthly(st)) && (
          <>
            <div className="tw">
              <table>
                <thead><tr><th className="txt">Statement date</th><th className="txt">Account</th><th>Net equity</th><th>Total IM</th><th>Margin excess</th><th title="Net equity as a share of initial margin — the ratio margin calls are set on">TNE / IM</th><th className="txt">Open positions</th><th className="txt">Orient's sums</th><th className="txt">Inside</th></tr></thead>
                <tbody>
                  {dailyRows.map((row) => row.kind === "nogroup" ? (
                    <tr key={`nogroup|${row.date}`} className="dayhead">
                      <td className="txt" colSpan={9}>
                        <button className="btn ghost" style={{ padding: "0 6px", marginRight: 6 }} onClick={() => toggleDay(row.date)} aria-expanded={row.open} aria-label={row.open ? "Fold this day" : "Open this day"}>{row.open ? "▾" : "▸"}</button>
                        <b>{fmtDate(row.date || null)}</b> <span className="faint">· group statement not open · {row.subs} sub-account statement{row.subs === 1 ? "" : "s"}</span>
                      </td>
                    </tr>
                  ) : ((st) => (
                    <tr key={st.checksum} className={row.kind === "group" ? "dayhead" : "daysub"}>
                      <td className="txt">{row.kind === "sub"
                        ? <div style={{ paddingLeft: 22 }}><span className="faint">└ </span>Sub-account<div className="faint" style={{ fontSize: 10 }}>{st.zipName}</div></div>
                        : <>
                            {row.first && <button className="btn ghost" style={{ padding: "0 6px", marginRight: 6 }} onClick={() => toggleDay(row.date)} aria-expanded={row.open} aria-label={row.open ? "Fold this day" : "Open this day"}>{row.open ? "▾" : "▸"}</button>}
                            <b>{fmtDate(st.date)}</b> <span className="faint">· group</span>
                            <div className="faint" style={{ fontSize: 10 }}>{st.zipName}{!row.open && row.subs ? ` · ${row.subs} sub-account statement${row.subs === 1 ? "" : "s"} folded` : ""}</div>
                          </>}
                      </td>
                      <td className="txt">{st.account || "—"}</td>
                      {(() => {
                        const sm = summaries.get(st.checksum);
                        if (!sm) return <td colSpan={6} className="txt faint">No Financial Summary in this zip</td>;
                        if (sm.problems.length) return <td colSpan={6} className="txt bad">Couldn't read the Financial Summary: {sm.problems[0]}{sm.problems.length > 1 ? ` (+${sm.problems.length - 1} more)` : ""}</td>;
                        const m = sm.main;
                        const cur = m?.ccy || "USD";
                        return (
                          <>
                            <td>{m ? cents(m.tne, cur) : "—"}</td>
                            <td>{m ? cents(m.im, cur) : "—"}</td>
                            <td className={m && m.excess < 0 ? "bad" : ""}>{m ? cents(m.excess, cur) : "—"}</td>
                            <td className={m && m.im > 0 && m.tne / m.im < 1 ? "bad" : ""}>{m && m.im > 0 ? ratioTxt(m.tne / m.im) : "—"}</td>
                            <td className="txt" style={{ fontSize: 12 }}>
                              {row.posElsewhere ? <span className="faint">Held in {row.posElsewhere} — {row.open ? "below" : "open the day to see them"}</span>
                                : !sm.positions ? <span className="faint">No Open Position file</span>
                                : !sm.positions.length ? <span className="faint">None</span>
                                : (() => {
                                  /*
                                   * A small table per statement: spreads first — paired by Orient's exchange
                                   * order id, else by rule (src/lib/statementSpreads.js) — then anything left
                                   * outright, then the legs as Orient lists them. The total is the legs' P/L,
                                   * which is Orient's own figure; the spreads above add up to it.
                                   */
                                  const sign = (n) => <b className={n > 0 ? "ok" : "bad"}>{n > 0 ? "+" : ""}{n}</b>;
                                  const px = (v) => (v === null || v === undefined ? "—" : +(+v).toFixed(4));
                                  const total = sm.positions.reduce((t, ps) => t + ps.upl, 0);
                                  /*
                                   * Spreads paired by rule are built from legs Orient left open after closing each
                                   * contract first-in-first-out on its own — so their legs can come from different
                                   * trades, and an entry price or P/L for the pair would be one the trader never
                                   * had. Their lots and settlement are right; their entry and P/L are not shown,
                                   * and their P/L is kept together on one line so the table still adds up.
                                   */
                                  const MIXED = "Orient closes each contract first-in-first-out on its own, so the legs left open can come from different spread trades. The lots and settlement price are right; an entry price or P/L for this pair would be one you never traded.";
                                  const ruled = sm.spreads.spreads.filter((sp) => sp.by === "rule");
                                  const mixedUpl = ruled.length ? ruled.reduce((t, sp) => t + sp.upl, 0) : null;
                                  const h = historyFor(st, sm);
                                  const legRows = (
                                    <>
                                      <tr className="legs-head"><td className="txt" colSpan={5}>Legs, as Orient lists them</td></tr>
                                      {sm.positions.map((ps) => (
                                        <tr key={`leg|${ps.account}|${ps.label}`} className="leg">
                                          <td className="txt">{ps.label}</td><td>{ps.lots > 0 ? "+" : ""}{ps.lots}</td><td>{px(ps.avg)}</td><td>{px(ps.settle)}</td><td>{cents(ps.upl, cur)}</td>
                                        </tr>
                                      ))}
                                    </>
                                  );
                                  if (h?.ok) return (
                                    /*
                                     * Spreads as traded: entry is the price each spread was actually done at, closed
                                     * first in first out spread against spread. Orient's open legs underneath. The two
                                     * totals differ by P/L Orient has already booked as realised by closing each leg on
                                     * its own; the last line checks the two agree in total, to the cent.
                                     */
                                    <table className="postable">
                                      <thead><tr><th className="txt">Spread, as traded</th><th>Lots</th><th>Entry</th><th>Settle</th><th>P/L</th></tr></thead>
                                      <tbody>
                                        {h.positions.map((p, i) => (
                                          <tr key={`h|${i}`}>
                                            <td className="txt">{p.label}{p.kind === "Outright" && <span className="faint"> outright</span>}</td>
                                            <td>{sign(p.lots)}</td><td>{px(p.entry)}</td><td>{px(p.settle)}</td><td className={p.upl < 0 ? "bad" : ""}>{p.upl === null ? "—" : cents(p.upl, cur)}</td>
                                          </tr>
                                        ))}
                                        <tr className="total"><td className="txt" colSpan={4}>Spreads' P/L</td><td className={h.bookUpl < 0 ? "bad" : ""}>{cents(h.bookUpl, cur)}</td></tr>
                                        {legRows}
                                        <tr className="total"><td className="txt" colSpan={4}>Orient's open legs</td><td className={total < 0 ? "bad" : ""}>{cents(total, cur)}</td></tr>
                                        <tr><td className="txt faint" colSpan={5} style={{ whiteSpace: "normal" }}>
                                          The {cents(h.bookUpl - total, cur)} between the two is P/L Orient has already booked as realised, by closing each contract first in first out on its own. From your trade confirmations since {h.since.replace(/(\d{4})(\d{2})(\d{2})/, "$3/$2/$1")}.{" "}
                                          {Math.abs(h.gap) < 0.01
                                            ? <span className="ok">Realised + unrealised ties to Orient's to the cent.</span>
                                            : <span className="warn">Realised + unrealised differs from Orient's by {cents(h.gap, cur)} — a day's statement may be missing.</span>}
                                        </td></tr>
                                      </tbody>
                                    </table>
                                  );
                                  return (
                                    <table className="postable">
                                      <thead><tr><th className="txt">Position</th><th>Lots</th><th>Entry</th><th>Settle</th><th>P/L</th></tr></thead>
                                      <tbody>
                                        {h && !h.ok && <tr><td className="txt warn" colSpan={5} style={{ whiteSpace: "normal" }}>Spreads as traded not shown: {h.why}</td></tr>}
                                        {sm.spreads.spreads.map((sp, i) => (
                                          <tr key={`sp|${i}`}>
                                            <td className="txt">{sp.label}{sp.by === "rule" && <span className="faint" title={MIXED}> · legs from different trades</span>}</td>
                                            <td>{sign(sp.lots)}</td>
                                            {sp.by === "rule"
                                              ? <><td className="faint" title={MIXED}>mixed</td><td>{px(sp.settle)}</td><td className="faint" title={MIXED}>not split</td></>
                                              : <><td>{px(sp.entry)}</td><td>{px(sp.settle)}</td><td className={sp.upl < 0 ? "bad" : ""}>{cents(sp.upl, cur)}</td></>}
                                          </tr>
                                        ))}
                                        {mixedUpl !== null && (
                                          <tr><td className="txt faint" colSpan={4} title={MIXED}>Not split by spread (legs from different trades)</td><td className={mixedUpl < 0 ? "bad" : ""}>{cents(mixedUpl, cur)}</td></tr>
                                        )}
                                        {sm.spreads.outrights.map((o, i) => (
                                          <tr key={`out|${i}`}>
                                            <td className="txt">{o.label} <span className="faint">outright</span></td>
                                            <td>{sign(o.lots)}</td><td>{px(o.avg)}</td><td>{px(o.settle)}</td><td className={o.upl < 0 ? "bad" : ""}>{cents(o.upl, cur)}</td>
                                          </tr>
                                        ))}
                                        {legRows}
                                        <tr className="total"><td className="txt" colSpan={4}>Total</td><td className={total < 0 ? "bad" : ""}>{cents(total, cur)}</td></tr>
                                      </tbody>
                                    </table>
                                  );
                                })()}
                            </td>
                            <td className={`txt ${sm.failed.length ? "warn" : "ok"}`} title={sm.failed.map((c) => (isFinite(c.got) ? `${c.label}: shows ${c.got.toFixed(2)}, adds up to ${c.want.toFixed(2)}` : c.label)).join("\n") || undefined}>
                              {sm.failed.length ? `${sm.failed.length} don't add up` : "Add up"}
                            </td>
                          </>
                        );
                      })()}
                      <td className="txt">
                        {/* Folded to a count; the files are there when wanted. */}
                        <button className="btn ghost" style={{ padding: "0 8px", fontSize: 11 }} aria-expanded={openFiles.has(st.checksum)} onClick={() => setOpenFiles((o) => { const n2 = new Set(o); if (n2.has(st.checksum)) n2.delete(st.checksum); else n2.add(st.checksum); return n2; })}>
                          {st.files.length} file{st.files.length === 1 ? "" : "s"} {openFiles.has(st.checksum) ? "▾" : "▸"}
                        </button>
                        {openFiles.has(st.checksum) && <div style={{ marginTop: 4 }}>
                        {st.stored && <span className="faint" style={{ marginRight: 8, fontSize: 11 }} title="Saved statements keep their CSV files only. Open the zip again to see its PDF.">Saved · PDF not kept</span>}
                        {st.files.map((f) => {
                          const id = `${st.checksum}|${f.name}`;
                          return f.kind === "csv"
                            ? <button key={f.name} className={`btn ghost${shown === id ? " on" : ""}`} style={{ margin: "2px 4px 2px 0" }} onClick={() => setShown(shown === id ? null : id)}>{f.name}</button>
                            : f.kind === "pdf"
                              ? <button key={f.name} className="btn ghost" style={{ margin: "2px 4px 2px 0" }} onClick={() => openPdf(f.blob)} title="Opens in a new tab. If the PDF has its own password, your PDF viewer will ask for it.">{f.name} ↗</button>
                              : <span key={f.name} className="faint" style={{ marginRight: 8 }}>{f.name}</span>;
                        })}
                        <div style={{ marginTop: 6 }}><button className="btn ghost bad" style={{ padding: "0 8px", fontSize: 11 }} onClick={() => removeStatement(st)} title="Asks you to type DELETE first">Delete this statement…</button></div>
                        </div>}
                      </td>
                    </tr>
                  ))(row.st))}
                </tbody>
              </table>
            </div>
            {read.length > 1 && (
              <div className={carry.length ? "warn" : "ok"} style={{ fontSize: 12 }}>
                {carry.length
                  ? <>Day to day: {carry.length} balance{carry.length === 1 ? " doesn't" : "s don't"} carry over — usually a missing day in between, or two statements for one day that disagree.
                      <ul style={{ margin: "4px 0 0 16px" }}>{carry.slice(0, 10).map((b, i) => <li key={`${b.date}|${b.no}|${i}`}>{b.sameDay
                        ? <>{fmtDate(b.date)}, account {b.no}: two statements for this day disagree — one opens at {cents(b.otherBeginning)} and closes at {cents(b.otherEnding)}, the other opens at {cents(b.beginning)} and closes at {cents(b.ending)}</>
                        : <>{fmtDate(b.date)}, account {b.no}: opens at {cents(b.beginning)}, previous day ({fmtDate(b.prevDate)}) closed at {cents(b.prevEnding)}</>}</li>)}</ul>
                      {carry.length > 10 && <span className="faint"> …and {carry.length - 10} more</span>}</>
                  : `Day to day: every opening balance matches the previous day's closing balance, across ${read.length} statements.`}
              </div>
            )}
            {shown && (() => {
              const [sum, name] = [shown.slice(0, shown.indexOf("|")), shown.slice(shown.indexOf("|") + 1)];
              const f = list.find((x) => x.checksum === sum)?.files.find((x) => x.name === name);
              if (!f) return null;
              const rows = csvRows(f.text);
              return (
                <div>
                  <div className="faint" style={{ fontSize: 11, margin: "8px 0 4px" }}>{name} · {plural(rows.length, "row")}, shown exactly as in the file</div>
                  <div className="tw tall">
                    <table>
                      <tbody>{rows.slice(0, 500).map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className="txt">{c}</td>)}</tr>)}</tbody>
                    </table>
                  </div>
                </div>
              );
            })()}
          </>
        )}
        <div className="faint" style={{ fontSize: 11 }}>Figures match within ${TOL.toFixed(2)} (a cent either way, for rounding). The book takes the latest statement's equity, settlement prices, margin and deposits from here.</div>
      </div>
    </section>
  );
}

// ---------- funds: deposits, withdrawals and equity tally ----------
function FundsTab({ pf, settings, setSettings, view }) {
  const ask = useConfirm();
  const brokers = settings.brokers;
  const today = new Date(); today.setMinutes(today.getMinutes() - today.getTimezoneOffset());
  const [f, setF] = useState({ broker: view !== "all" ? view : brokers[0]?.id, type: "deposit", amount: "", date: today.toISOString().slice(0, 10), note: "", category: CHARGE_TYPES[0], monthly: false });
  const [msg, setMsg] = useState(null);
  const bname = (id) => brokers.find((b) => b.id === id)?.name || id;
  const cash = [...(settings.cash || [])].filter((c) => view === "all" || c.broker === view).sort((a, b) => new Date(b.ts) - new Date(a.ts));
  const set = (k, v) => { setF((x) => ({ ...x, [k]: v })); setMsg(null); };
  const add = () => {
    if (!(n(f.amount) > 0) || !f.broker || !f.date) return;
    const entry = { id: crypto.randomUUID(), broker: f.broker, type: f.type, amount: n(f.amount), ts: new Date(`${f.date}T12:00:00`).toISOString(), note: f.note.trim(), source: "manual" };
    if (f.type === "charge") { entry.category = f.category; if (f.monthly) entry.recurring = "monthly"; }
    setSettings((s) => ({ ...s, cash: [...(s.cash || []), entry] }));
    setMsg(["ok", f.type === "charge" ? `Recorded ${f.category} charge of ${money(entry.amount)}${f.monthly ? " a month" : ""} for ${bname(f.broker)}.` : `Recorded ${f.type} of ${money(entry.amount)} for ${bname(f.broker)}.`]);
    setF((x) => ({ ...x, amount: "", note: "" }));
  };
  const remove = async (id) => {
    const c = (settings.cash || []).find((x) => x.id === id);
    const { ok } = await ask({
      title: "Delete this entry?",
      body: c ? `${c.type === "charge" ? c.category || "Charge" : c.type === "deposit" ? "Deposit" : "Withdrawal"} of ${money(n(c.amount))} on ${new Date(c.ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}.` : null,
      detail: "Account equity is worked out from this ledger, so your capital and TNE/IM will change.",
      confirmLabel: "Delete entry", tone: "danger",
    });
    if (ok) setSettings((s) => ({ ...s, cash: s.cash.filter((c2) => c2.id !== id) }));
  };
  const stopMonthly = async (id) => {
    const { ok } = await ask({
      title: "Stop this monthly charge?",
      body: "It stops from today. The months already charged stay on the ledger.",
      detail: "Use this when a subscription ends — it keeps the history honest rather than deleting the charge.",
      confirmLabel: "Stop from today",
    });
    if (ok) setSettings((s) => ({ ...s, cash: s.cash.map((c) => (c.id === id ? { ...c, endTs: new Date().toISOString() } : c)) }));
  };
  const setStmt = (id, v) => setSettings((s) => ({ ...s, statement: { ...(s.statement || {}), [id]: v } }));
  const accts = pf.accounts.filter((a) => view === "all" || a.id === view);
  /*
   * The ledger: for an account the broker's statements cover, its deposits and withdrawals come
   * from them (read-only). Anything typed for that account is a fallback, and says whether it is
   * counted: only while no statement shows it yet.
   */
  const fed = accts.filter((a) => a.fromStatement);
  const ledger = [
    ...fed.flatMap((a) => a.fromStatement.cash.map((x) => ({ id: `st|${a.id}|${x.account}|${x.date}`, ts: `${x.date}T12:00:00`, broker: a.id, type: x.amount > 0 ? "deposit" : "withdrawal", amount: Math.abs(x.amount), note: `Sub-account ${x.account.slice(-4)} · Cash Adjustments`, source: "statement" }))),
    ...cash.map((c) => {
      const a = fed.find((x) => x.id === c.broker);
      if (!a || c.type === "charge") return c;
      const onIt = a.fromStatement.onStatement(c);
      const after = c.ts.slice(0, 10) > a.fromStatement.date;
      return { ...c, status: onIt ? { counted: false, text: "On Orient's statement — not counted again" } : after ? { counted: true, text: "Not yet on a statement — counted for now" } : { counted: false, text: "Not on Orient's statements — not counted" } };
    }),
  ].sort((x, y) => new Date(y.ts) - new Date(x.ts));

  return (
    <>
    <div className="grid-fills">
      <section className="panel">
        <div className="ph"><h2>Record money in, out or charged</h2></div>
        {fed.length > 0 && <div className="faint" style={{ fontSize: 12, padding: "0 16px" }}>For {fed.map((a) => a.name).join(", ")}, Orient's statements fill the ledger. Type an entry only for money in transit — it counts until a statement shows it.</div>}
        <div className="pb fg">
          <div className="seg seg3" role="group" aria-label="Type">
            <button className={f.type === "deposit" ? "on-buy" : ""} aria-pressed={f.type === "deposit"} onClick={() => set("type", "deposit")}>Deposit</button>
            <button className={f.type === "withdrawal" ? "on-sell" : ""} aria-pressed={f.type === "withdrawal"} onClick={() => set("type", "withdrawal")}>Withdrawal</button>
            <button className={f.type === "charge" ? "on-charge" : ""} aria-pressed={f.type === "charge"} onClick={() => set("type", "charge")}>Charge</button>
          </div>
          {f.type === "charge" && (
            <div className="fg">
              <F label="Type of charge"><select className="in" value={f.category} onChange={(e) => set("category", e.target.value)}>{CHARGE_TYPES.map((c) => <option key={c}>{c}</option>)}</select></F>
              <label className="check"><input type="checkbox" checked={f.monthly} onChange={(e) => set("monthly", e.target.checked)} /><span>Repeats every month from this date<br /><span className="faint">For subscriptions like market data or platform fees. Added automatically each month until you stop it.</span></span></label>
            </div>
          )}
          <div className="fg c2">
            <F label="Account"><select className="in" value={f.broker} onChange={(e) => set("broker", e.target.value)}>{brokers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></F>
            {/* The account above decides the currency — a deposit into an INR account is
                in rupees whatever else is on screen. */}
            <F label={`Amount (${symbolFor(brokers.find((b) => b.id === f.broker)?.currency).trim()})`}><input className="in" type="number" min="0" step="0.01" value={f.amount} onChange={(e) => set("amount", e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} /></F>
            <F label="Date"><input className="in" type="date" value={f.date} onChange={(e) => set("date", e.target.value)} /></F>
            <F label="Note (optional)"><input className="in" value={f.note} placeholder="e.g. Wire ref 4471" onChange={(e) => set("note", e.target.value)} /></F>
          </div>
          <button className={`btn full ${f.type === "deposit" ? "buy" : f.type === "charge" ? "charge" : "sell"}`} disabled={!(n(f.amount) > 0)} onClick={add}>Record {f.type}{n(f.amount) > 0 ? ` of ${money(n(f.amount), brokers.find((b) => b.id === f.broker)?.currency)}${f.type === "charge" && f.monthly ? " a month" : ""}` : ""}</button>
          {msg && <div className={msg[0]} style={{ fontSize: 12 }}>{msg[1]}</div>}
          <small className="faint">Once an account has deposits or withdrawals here, its equity starts from net deposits instead of the Capital typed in Settings. Charges reduce equity. MT5 deal reports that include balance rows can add deposits automatically on upload.</small>
        </div>
      </section>

      <div>
        <section className="panel">
          <div className="ph"><h2>Equity tally<span className="dim">How Nexus arrives at each account's net equity. Enter the broker's figure to check it.</span></h2></div>
          <div className="tw">
            <table>
              <thead><tr><th className="txt">Account</th><th>Deposits</th><th>Withdrawals</th><th>Net funded</th><th>Realized P&amp;L</th><th>Charges</th><th>Open P&amp;L</th><th>Nexus equity</th><th>Broker statement</th><th>Difference</th></tr></thead>
              <tbody>
                {accts.map((a) => {
                  const st = settings.statement?.[a.id];
                  const diff = has(st) ? n(st) - a.TNE : null;
                  const ok = diff !== null && Math.abs(diff) < 1;
                  if (a.fromStatement) {
                    // Run on the broker's statements: Orient's equity at the close, plus what has changed since.
                    const fs = a.fromStatement;
                    const dep = sum(fs.cash.filter((x) => x.amount > 0), (x) => x.amount), wd = sum(fs.cash.filter((x) => x.amount < 0), (x) => -x.amount);
                    const transit = sum(fs.transit, (c) => (c.type === "withdrawal" ? -n(c.amount) : n(c.amount)));
                    const stDate = new Date(`${fs.date}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });
                    const fp = fs.fillsPl, orientPl = +(fs.sums.pl + fs.sums.upl).toFixed(2), mine = +(fp.realised + fp.open).toFixed(2), gap = +(mine - orientPl).toFixed(2);
                    return (
                      <React.Fragment key={a.id}>
                      <tr>
                        <td className="txt"><b>{a.name}</b><div className="faint" style={{ fontSize: 11 }}>From Orient's statements ({fs.days} days)</div></td>
                        <td className="ok">{dep ? money(dep) : "—"}</td>
                        <td className="bad">{wd ? money(-wd) : "—"}</td>
                        <td><b>{money(fs.sums.opening + dep - wd)}</b>{fs.sums.opening ? <div className="faint" style={{ fontSize: 10 }}>incl. {money(fs.sums.opening)} opening balance</div> : null}</td>
                        <td className={pc(fs.sums.pl)}>{signed(fs.sums.pl)}<div className="faint" style={{ fontSize: 10 }}>Orient's Profit/Loss</div></td>
                        <td className={fs.sums.charges ? "bad" : "faint"} title={`Commission ${fs.sums.commission.toFixed(2)} · fees ${fs.sums.fee.toFixed(2)} · GST ${fs.sums.gst.toFixed(2)} · interest ${fs.sums.interest.toFixed(2)}`}>{fs.sums.charges ? money(fs.sums.charges) : "—"}<div className="faint" style={{ fontSize: 10 }}>commission, fees, GST, interest</div></td>
                        <td className={pc(fs.sums.upl)}>{signed(fs.sums.upl)}<div className="faint" style={{ fontSize: 10 }}>at the close of {stDate}</div></td>
                        <td><b>{money(a.TNE)}</b><div className="faint" style={{ fontSize: 10 }}>{money(fs.equity)} at the close · <span className={pc(fs.sinceClose)}>{signed(fs.sinceClose)}</span> since{transit ? <> · {signed(transit)} in transit</> : null}</div></td>
                        <td className={`txt ${Math.abs(fs.sums.unexplained) < 0.01 ? "ok" : "warn"}`} colSpan={2} style={{ fontSize: 12 }}>
                          {Math.abs(fs.sums.unexplained) < 0.01 ? "✓ Adds up to Orient's equity, to the cent" : <>{signed(fs.sums.unexplained)} not explained by the statements loaded — a day's statement may be missing</>}
                        </td>
                      </tr>
                      <tr>
                        <td className="txt">Your TT fills<div className="faint" style={{ fontSize: 11 }}>Up to Orient's close of {stDate} · {fs.method === "fifo" ? "first in, first out" : <span className="warn">matched {fs.method} — Orient uses first in, first out</span>}</div></td>
                        <td colSpan={3} className="txt faint" style={{ fontSize: 12 }}>Your P/L, worked out from your fills, against Orient's</td>
                        <td className={pc(fp.realised)}>{signed(fp.realised)}<div className="faint" style={{ fontSize: 10 }}>Orient: {signed(fs.sums.pl)}</div></td>
                        <td className="faint" style={{ fontSize: 11 }}>before charges</td>
                        <td className={pc(fp.open)}>{signed(fp.open)}<div className="faint" style={{ fontSize: 10 }}>Orient: {signed(fs.sums.upl)}{fp.unpriced ? <span className="warn"> · {fp.unpriced} not priced</span> : null}</div></td>
                        <td><b className={pc(mine)}>{signed(mine)}</b><div className="faint" style={{ fontSize: 10 }}>Orient: {signed(orientPl)}</div></td>
                        <td className={`txt ${Math.abs(gap) < 0.01 ? "ok" : "warn"}`} colSpan={2} style={{ fontSize: 12 }} title="Realised and open can split differently if trades are matched differently; the total should agree.">
                          {Math.abs(gap) < 0.01 ? "✓ Your fills tie to Orient's P/L, to the cent" : <>{signed(gap)} between your fills and Orient — open Statements to see which trades don't match</>}
                        </td>
                      </tr>
                      </React.Fragment>
                    );
                  }
                  return (
                    <tr key={a.id}>
                      <td className="txt"><b>{a.name}</b>{!a.fund.fromLedger && <div className="faint" style={{ fontSize: 11 }}>No ledger yet: using Capital {money(n(settings.brokers.find((b) => b.id === a.id)?.capital))}</div>}</td>
                      <td className="ok">{a.fund.dep ? money(a.fund.dep) : "—"}</td>
                      <td className="bad">{a.fund.wd ? money(-a.fund.wd) : "—"}</td>
                      <td><b>{money(a.fund.base)}</b></td>
                      <td className={pc(a.realizedAll)}>{signed(a.realizedAll)}{!a.fund.fromLedger && !settings.limits.includeRealized && <div className="faint" style={{ fontSize: 10 }}>not added</div>}</td>
                      <td className={a.fund.charges ? "bad" : "faint"}>{a.fund.charges ? money(-a.fund.charges) : "—"}</td>
                      <td className={pc(a.upnl)}>{signed(a.upnl)}</td>
                      <td><b>{money(a.TNE)}</b></td>
                      <td><input className="cell" style={{ width: 110 }} type="number" step="0.01" placeholder="Enter" value={st ?? ""} onChange={(e) => setStmt(a.id, e.target.value)} aria-label={`Broker statement equity ${a.name}`} /></td>
                      <td className={diff === null ? "faint" : ok ? "ok" : "bad"}>{diff === null ? "—" : ok ? "✓ Matches" : signed(diff)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="pb faint" style={{ fontSize: 11 }}>Nexus equity = deposits − withdrawals + realized P&amp;L (after commission and swap) − charges + open P&amp;L at the current prices you've entered. A difference usually means a missing deposit or withdrawal, fees the broker charged outside the fills, or a current price that isn't up to date. For an account on Orient's statements every column is Orient's own sum over the statements loaded, and equity is Orient's at the last close plus what has changed since.</div>
        </section>

        {(() => {
          const ch = (settings.cash || []).filter((c) => c.type === "charge" && (view === "all" || c.broker === view));
          if (!ch.length) return null;
          const cats = CHARGE_TYPES.filter((t) => ch.some((c) => c.category === t));
          const accIds = [...new Set(ch.map((c) => c.broker))];
          return (
            <section className="panel">
              <div className="ph"><h2>Charges to date<span className="dim">by type and account</span></h2></div>
              <div className="tw">
                <table>
                  <thead><tr><th className="txt">Type</th>{accIds.map((id) => <th key={id}>{bname(id)}</th>)}<th>Total</th></tr></thead>
                  <tbody>
                    {cats.map((t) => (
                      <tr key={t}><td className="txt">{t}</td>{accIds.map((id) => { const v = sum(ch.filter((c) => c.category === t && c.broker === id), chargeTotal); return <td key={id} className={v ? "bad" : "faint"}>{v ? money(-v) : "—"}</td>; })}<td className="bad"><b>{money(-sum(ch.filter((c) => c.category === t), chargeTotal))}</b></td></tr>
                    ))}
                    <tr className="total"><td className="txt">Total</td>{accIds.map((id) => <td key={id}>{money(-sum(ch.filter((c) => c.broker === id), chargeTotal))}</td>)}<td>{money(-sum(ch, chargeTotal))}</td></tr>
                  </tbody>
                </table>
              </div>
            </section>
          );
        })()}

        <section className="panel">
          <div className="ph"><h2>Ledger<span className="dim">{ledger.length}</span></h2></div>
          {ledger.length === 0 ? <div className="empty">No deposits, withdrawals or charges recorded yet.</div> : (
            <div className="tw tall">
              <table>
                <thead><tr><th className="txt">Date</th><th className="txt">Account</th><th className="txt">Type</th><th>Amount</th><th className="txt">Note</th><th className="txt">Source</th><th></th></tr></thead>
                <tbody>
                  {ledger.map((c) => (
                    <tr key={c.id} className={c.source === "statement" ? "" : undefined}>
                      <td className="txt dim">{new Date(c.ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}</td>
                      <td className="txt">{bname(c.broker)}</td>
                      <td className="txt"><span className={`side ${c.type === "deposit" ? "long" : c.type === "charge" ? "chg" : "short"}`}>{c.type === "deposit" ? "Deposit" : c.type === "charge" ? "Charge" : "Withdrawal"}</span></td>
                      <td className={c.type === "deposit" ? "ok" : "bad"}><b>{c.type === "deposit" ? "+" : "−"}{money(n(c.amount))}</b>{c.recurring === "monthly" && <div className="faint" style={{ fontSize: 10 }}>a month · {monthsCharged(c)}× = {money(chargeTotal(c))}</div>}</td>
                      <td className="txt dim">{c.type === "charge" && <b style={{ color: "var(--text)", fontWeight: 500 }}>{c.category}{c.recurring === "monthly" ? (c.endTs ? ` (monthly, stopped ${new Date(c.endTs).toLocaleDateString(undefined, { day: "numeric", month: "short" })})` : " (monthly)") : ""}{c.note ? " · " : ""}</b>}{c.note || (c.type === "charge" ? "" : "—")}</td>
                      <td className="txt faint">{c.source === "statement" ? <span className="ok">Orient's statement</span> : c.source === "csv" ? "Upload" : "Manual"}{c.status && <div className={c.status.counted ? "warn" : "faint"} style={{ fontSize: 10 }}>{c.status.text}</div>}</td>
                      <td style={{ whiteSpace: "nowrap" }}>{c.source !== "statement" && <>{c.recurring === "monthly" && !c.endTs && <button className="btn ghost" style={{ marginRight: 4 }} onClick={() => stopMonthly(c.id)}>Stop</button>}<button className="btn ghost" onClick={() => remove(c.id)} aria-label="Delete entry">✕</button></>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
    </>
  );
}

// =====================================================================
// Analysis: how the book has actually done. Everything here is built from
// closed trades, so it is realized money — open positions are excluded.
// P&L colour is backed up by a signed number and by which side of zero a
// bar sits on, so the sign never depends on telling red from green.
const HOUR = 3600e3;
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const monthName = (ym) => `${MONTHS[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;

function analyse(closed) {
  const t = [...closed].sort((a, b) => new Date(a.closeTs) - new Date(b.closeTs));
  const wins = t.filter((x) => x.pnl > 0), losses = t.filter((x) => x.pnl < 0);
  const grossWin = sum(wins, (x) => x.pnl), grossLoss = Math.abs(sum(losses, (x) => x.pnl));
  const net = sum(t, (x) => x.pnl);

  // Equity curve and the deepest fall from a peak along the way.
  let run = 0, peak = 0, maxDD = 0, ddAt = null;
  const curve = t.map((x) => {
    run += x.pnl;
    if (run > peak) peak = run;
    const dd = peak - run;
    if (dd > maxDD) { maxDD = dd; ddAt = x.closeTs; }
    return { ts: x.closeTs, equity: run, pnl: x.pnl, product: x.product };
  });

  // Longest run of winners and of losers, in a single pass.
  let winStreak = 0, lossStreak = 0, cw = 0, cl = 0;
  t.forEach((x) => {
    if (x.pnl > 0) { cw++; cl = 0; } else if (x.pnl < 0) { cl++; cw = 0; } else { cw = 0; cl = 0; }
    winStreak = Math.max(winStreak, cw); lossStreak = Math.max(lossStreak, cl);
  });

  const group = (keyOf) => {
    const m = {};
    t.forEach((x) => {
      const k = keyOf(x);
      const g = (m[k] ||= { key: k, trades: 0, lots: 0, wins: 0, net: 0, gw: 0, gl: 0 });
      g.trades++; g.lots += x.qty; g.net += x.pnl;
      if (x.pnl > 0) { g.wins++; g.gw += x.pnl; } else if (x.pnl < 0) g.gl += Math.abs(x.pnl);
    });
    return Object.values(m).sort((a, b) => b.net - a.net);
  };

  const held = t.map((x) => (new Date(x.closeTs) - new Date(x.openTs)) / HOUR).filter((h) => isFinite(h) && h >= 0);
  const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const i = s.length >> 1;
    return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };

  return {
    trades: t, n: t.length, net, wins: wins.length, losses: losses.length,
    winRate: t.length ? wins.length / t.length : null,
    grossWin, grossLoss,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : null),
    expectancy: t.length ? net / t.length : null,
    avgWin: wins.length ? grossWin / wins.length : 0,
    avgLoss: losses.length ? grossLoss / losses.length : 0,
    topWins: [...t].filter((x) => x.pnl > 0).sort((a, b) => b.pnl - a.pnl).slice(0, 5),
    topLosses: [...t].filter((x) => x.pnl < 0).sort((a, b) => a.pnl - b.pnl).slice(0, 5),
    curve, peak, maxDD, ddAt, winStreak, lossStreak,
    byProduct: group((x) => x.product),
    // The local month, the same calendar as Daily P&L and the Closed filter: a trade closed late on
    // the 31st in UTC is the 1st where the trader sits, and the month must agree with the day.
    byMonth: group((x) => dayKey(x.closeTs).slice(0, 7)).sort((a, b) => a.key.localeCompare(b.key)),
    lots: sum(t, (x) => x.qty),
    medianHours: median(held),
  };
}

// Cumulative realized P&L. One series, so it needs no legend — the title names it.
// Magnitude with polarity: bars run left for a loss and right for a profit, and
// every bar is labelled with its signed value, so colour is never the only cue.
function DivergingBars({ rows, label = "row" }) {
  if (!rows.length) return <div className="empty">Nothing to show yet.</div>;
  const max = Math.max(...rows.map((r) => Math.abs(r.value)), 1);
  return (
    <div className="dbars">
      {rows.map((r) => {
        const w = (Math.abs(r.value) / max) * 50;
        const neg = r.value < 0;
        return (
          <div className="dbar" key={r.key} title={`${r.key}: ${signed(r.value)}`}>
            <span className="dbar-label txt" title={r.key}>{r.key}</span>
            <span className="dbar-track">
              <i className="dbar-zero" />
              <i className={`dbar-fill ${neg ? "neg" : "pos"}`}
                 style={neg ? { right: "50%", width: `${w}%` } : { left: "50%", width: `${w}%` }} />
            </span>
            <span className={`dbar-val ${pc(r.value)}`}>{signed(r.value)}</span>
            <span className="dbar-sub faint">{r.sub}</span>
          </div>
        );
      })}
    </div>
  );
}

const BigTrade = ({ x }) => (
  <tr>
    <td className="txt"><b>{x.product}</b></td>
    <td><Side s={x.side} /></td><td>{qty(x.qty)}</td>
    <td>{px(x.avgEntry)}</td><td>{px(x.avgExit)}</td>
    <td className="dim">{dt(x.openTs)}</td><td className="dim">{dt(x.closeTs)}</td>
    <td className={pc(x.pnl)}><b>{signed(x.pnl)}</b></td>
  </tr>
);

/*
 * Re-runs the book as it stood at the close of each day in `days`.
 *
 * Two deliberate substitutions, both of them about prices nobody wrote down:
 *   marks: {} — an open position is carried at its entry price, so equity here
 *     is funding plus realized money and carries no open profit or loss.
 *   cash filtered to the date — money that had not been paid in yet must not
 *     be counted as if it had.
 * Everything else is the live margin engine, so a reconstructed margin figure
 * is worked out exactly the way today's is.
 */
function reconstruct(fills, settings, days) {
  if (!days.length) return [];
  const traded = [...fills].sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const cash = settings.cash || [];
  return days.map((d) => {
    const at = endOfDay(d);
    const scoped = { ...settings, marks: {}, cash: cash.filter((c) => new Date(c.ts) <= at) };
    const pf = portfolio(traded.filter((f) => new Date(f.ts) <= at), scoped, at);
    return {
      d,
      byBroker: Object.fromEntries(pf.accounts.map((a) => {
        const prod = {};
        for (const r of a.rows) {
          const lots = Math.abs(r.lots);
          if (lots && r.product) prod[r.product] = (prod[r.product] || 0) + lots;
        }
        return [a.id, {
          tne: Math.round(a.TNE),
          im: Math.round(a.IM),
          lots: Math.round(a.rows.reduce((t, r) => t + Math.abs(r.lots), 0) * 1e4) / 1e4,
          prod,
        }];
      })),
    };
  });
}


/*
 * Evenly spaced date labels along the foot of a chart.
 *
 * Two dates at the ends told you the range and nothing about the middle — no way to read
 * when a drawdown started without counting pixels. Six or so, thinned to whatever fits the
 * width, and always including the last day so the right edge is dated.
 */
function dateTicks(days, want = 6) {
  if (days.length <= want) return days;
  const step = Math.ceil(days.length / want);
  const out = [];
  for (let i = 0; i < days.length; i += step) out.push(days[i]);
  const last = days[days.length - 1];
  if (out[out.length - 1] !== last) {
    // Replace rather than append when the last tick would collide with the end.
    if ((days.length - 1) - days.indexOf(out[out.length - 1]) < step / 2) out.pop();
    out.push(last);
  }
  return out;
}

const shortDay = (d) =>
  new Date(endOfDay(d)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const longDay = (d) =>
  new Date(endOfDay(d)).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "2-digit" });

// Enough hues to tell four or five accounts apart, all of them at home next to
// navy. Colour is never the only cue: every line is named in the legend and
// again in the tooltip.
const LINE_COLOURS = ["#1F4E8C", "#0E7A53", "#A86A0C", "#6B4FA8", "#C0313A"];
// For stacked products, which need more of them and no red — red reads as a loss
// everywhere else on this screen and a product is not a loss.
const STACK_COLOURS = ["#1F4E8C", "#0E7A53", "#A86A0C", "#6B4FA8", "#2B7C9E", "#7A6A2E", "#4A5568", "#8C4F7A"];

function MarginHistory({ pf, fills, settings, view, history }) {
  const [metric, setMetric] = useState("ratio");
  const [hover, setHover] = useState(null);

  const days = useMemo(() => reconstructionDays(fills, history), [fills, history]);
  const rebuilt = useMemo(() => reconstruct(fills, settings, days), [fills, settings, days]);
  const brokers = settings.brokers.filter((b) => view === "all" || b.id === view);
  const { days: axis, lines, join } = useMemo(
    () => buildSeries({ reconstructed: rebuilt, history, brokers }),
    [rebuilt, history, brokers],
  );

  /*
   * Realized money is worked out here rather than read off the record.
   *
   * Closed trades are permanent and carry both the money and the moment, so this is exact
   * for every day there has ever been — no reconstruction, no join, no caveat. It is the
   * one series on this chart with nothing to apologise for.
   */
  const closed = useMemo(
    () => pf.book.closed.filter((c) => view === "all" || c.broker === view),
    [pf.book.closed, view],
  );
  const realized = useMemo(() => realizedByDay(closed, axis), [closed, axis]);

  const M = METRICS.find((m) => m.key === metric);
  const fmt = (v) => v === null || v === undefined || !isFinite(v) ? "—"
    : M.fmt === "money" ? money(v) : M.fmt === "ratio" ? ratioTxt(v) : qty(v);

  const W = 760, H = 240, pad = { l: 56, r: 12, t: 14, b: 40 };
  const ticks3 = (lo, hi) => [lo, lo + (hi - lo) / 2, hi];
  const xOf = (d, i0) => pad.l + (i0 * (W - pad.l - pad.r)) / Math.max(1, axis.length - 1);
  const xi = Object.fromEntries(axis.map((d, i) => [d, i]));
  const x = (d) => xOf(d, xi[d]);

  const pick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round((((e.clientX - r.left) / r.width) * W - pad.l) / ((W - pad.l - pad.r) / Math.max(1, axis.length - 1)));
    setHover(axis[Math.max(0, Math.min(axis.length - 1, i))]);
  };

  const controls = (
    <div className="hist-head">
      <div className="hist-metrics" role="tablist" aria-label="What to plot">
        {METRICS.map((m) => (
          <button key={m.key} type="button" role="tab" aria-selected={m.key === metric}
            className={m.key === metric ? "on" : undefined} onClick={() => { setMetric(m.key); setHover(null); }}>{m.label}</button>
        ))}
      </div>
    </div>
  );

  if (axis.length < 2) return (
    <div>
      {controls}
      <div className="empty">
        Not enough history yet. This chart needs at least two days with something on the
        book — either from fills you have already loaded, or from the daily record, which
        starts the first time you open RAMP after today.
      </div>
    </div>
  );

  const axisFoot = (
    <>
      {dateTicks(axis).map((d) => (
        <text key={d} x={x(d)} y={H - 22} fontSize="10" fill="var(--faint)"
          textAnchor={d === axis[0] ? "start" : d === axis[axis.length - 1] ? "end" : "middle"}>
          {shortDay(d)}
        </text>
      ))}
      {/* The year, once, under the right-hand end — the ticks carry day and month and a
          chart spanning a year boundary would otherwise never say which year it is in. */}
      <text x={W - pad.r} y={H - 7} fontSize="9" textAnchor="end" fill="var(--faint)">
        {new Date(endOfDay(axis[axis.length - 1])).getFullYear()}
      </text>
    </>
  );

  const joinMark = join && xi[join] !== undefined ? (
    <g>
      <line x1={x(join)} x2={x(join)} y1={pad.t - 4} y2={H - pad.b} stroke="var(--warn)" strokeWidth="1" strokeDasharray="3 3" />
      <text x={x(join) + 4} y={pad.t + 4} fontSize="10" fill="var(--warn)">Daily record starts</text>
    </g>
  ) : null;

  // ---------- lots: stacked by product ----------
  if (M.stacked) {
    /*
     * Volume comes straight off the fills, not off the day-by-day series.
     *
     * A fill is a permanent record of something that happened at a moment, so this is
     * exact for every day there has ever been — there is nothing to rebuild and no join to
     * mark, the same as realized money. The series above exists to answer what the book
     * looked like; this answers what went through it.
     */
    const traded = M.fromFills ? tradedByDay(fills, brokers.map((b) => b.id)) : null;

    const lotsAt = (d) => {
      const out = {};
      for (const l of lines) {
        const p = l.points.find((q) => q.d === d);
        if (!p) continue;
        const prod = p.prod && Object.keys(p.prod).length ? p.prod : null;
        if (prod) for (const [k, v] of Object.entries(prod)) out[k] = (out[k] || 0) + v;
        // A day recorded before products were broken out still knows its total, so it is
        // drawn as one block and named for what it is rather than dropped.
        else if (p.lots) out["Not broken down"] = (out["Not broken down"] || 0) + p.lots;
      }
      return out;
    };
    const perDay = axis.map((d) => ({ d, prod: traded ? (traded.get(d)?.prod ?? {}) : lotsAt(d) }));
    const products = [...new Set(perDay.flatMap((r) => Object.keys(r.prod)))].sort();
    const totalAt = (r) => Object.values(r.prod).reduce((t, v) => t + v, 0);
    const hi = Math.max(1, ...perDay.map(totalAt));
    const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / hi);
    const bw = Math.max(1.5, ((W - pad.l - pad.r) / Math.max(1, axis.length)) * 0.75);
    const h = hover ? perDay.find((r) => r.d === hover) : null;

    if (!products.length) return (
      <div>{controls}<div className="empty">
        {M.fromFills ? "Nothing was traded on any day in this range." : "No lots were held on any day in this range."}
      </div></div>
    );

    return (
      <div>
        {controls}
        <div className="hist-legend stack">
          {products.map((name, i) => (
            <span key={name}><i style={{ background: STACK_COLOURS[i % STACK_COLOURS.length] }} />{name}</span>
          ))}
        </div>
        <div style={{ position: "relative" }}>
          <svg viewBox={`0 0 ${W} ${H}`} role="img" className="chart-svg"
            aria-label={`${M.label} per day by product, ${longDay(axis[0])} to ${longDay(axis[axis.length - 1])}`}
            onMouseMove={pick} onMouseLeave={() => setHover(null)} style={{ cursor: "crosshair" }}>
            {ticks3(0, hi).map((t, i) => (
              <g key={i}>
                <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="var(--line)" strokeWidth="1" />
                <text x={pad.l - 7} y={y(t) + 3.5} textAnchor="end" fontSize="10" fill="var(--faint)">{qty(Math.round(t * 100) / 100)}</text>
              </g>
            ))}
            {!M.fromFills && joinMark}
            {perDay.map((r) => {
              let acc = 0;
              return (
                <g key={r.d}>
                  {products.map((name, i) => {
                    const v = r.prod[name] || 0;
                    if (!v) return null;
                    const y0 = y(acc + v), y1 = y(acc);
                    acc += v;
                    return <rect key={name} x={x(r.d) - bw / 2} y={y0} width={bw} height={Math.max(0.5, y1 - y0)}
                      fill={STACK_COLOURS[i % STACK_COLOURS.length]} opacity={hover && hover !== r.d ? 0.45 : 1} />;
                  })}
                </g>
              );
            })}
            {axisFoot}
          </svg>
          {/* A flat day still answers the question. Showing nothing where the bar has no
              height reads as the chart having stopped working. */}
          {h && (
            <div className="chart-tip" style={{ left: `${(x(h.d) / W) * 100}%` }}>
              <b>{longDay(h.d)}</b>
              {totalAt(h) > 0 ? (
                <>
                  {products.filter((n) => h.prod[n]).map((n) => (
                    <span key={n} className="tip-row"><i>{n}</i><b>{qty(h.prod[n])}</b></span>
                  ))}
                  <span className="tip-row tip-total"><i>Total</i><b>{qty(totalAt(h))} lots</b></span>
                </>
              ) : (
                <span>{M.fromFills ? "Nothing traded" : "Flat — nothing on the book"}</span>
              )}
            </div>
          )}
        </div>
        <p className="hist-note">
          {M.fromFills ? (
            <>Lots that changed hands each day, stacked by product. <b>Every fill counts,
            both sides</b> — buying five and selling them again is ten, which is what the
            exchange reports and what commission is charged on. Spread legs are skipped;
            the spread is the trade. Exact for every day: a fill is a record of something
            that happened, so there is nothing here that had to be rebuilt.</>
          ) : (
            <>Lots on the book at the close of each day, stacked by product — what you
            carried overnight. A position opened and closed inside one session never
            appears here, so a busy day that ended flat reads as nothing at all; the
            <b> Lots traded</b> tab is where that day shows up. Broken down exactly: what
            was on the book is a fact about your fills, not something that depended on a
            price nobody saved.</>
          )}
        </p>
      </div>
    );
  }

  // ---------- everything else: one line per broker ----------
  const valueAt = (l, d) => {
    if (metric === "realized") {
      const r = realized.get(d);
      return r && r[l.id] !== undefined ? r[l.id] : null;
    }
    const p = l.points.find((q) => q.d === d);
    return p ? valueOf(p, metric) : null;
  };
  const recordedAt = (l, d) => {
    if (metric === "realized") return true;   // exact everywhere; see realizedByDay
    const p = l.points.find((q) => q.d === d);
    return p ? p.recorded : false;
  };

  const drawn = lines
    .map((l) => ({ ...l, vals: axis.map((d) => ({ d, v: valueAt(l, d), recorded: recordedAt(l, d) })).filter((p) => p.v !== null) }))
    .filter((l) => l.vals.length > 1);

  if (!drawn.length) return (
    <div>{controls}<div className="empty">Nothing to plot for this yet.</div></div>
  );

  const all = drawn.flatMap((l) => l.vals.map((p) => p.v));
  let lo = Math.min(...all, metric === "ratio" ? Math.min(...all) : 0);
  let hi = Math.max(...all);
  if (hi === lo) { hi = lo + 1; lo -= 1; }
  const span = hi - lo;
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - (v - lo) / span);
  const path = (pts) => pts.map((p, i) => `${i ? "L" : "M"}${x(p.d).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");

  return (
    <div>
      {controls}
      <div className="hist-legend">
        {drawn.map((l, i) => (
          <span key={l.id}><i style={{ background: LINE_COLOURS[i % LINE_COLOURS.length] }} />{l.name}</span>
        ))}
      </div>
      <div style={{ position: "relative" }}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" className="chart-svg"
          aria-label={`${M.label} per broker account, ${longDay(axis[0])} to ${longDay(axis[axis.length - 1])}`}
          onMouseMove={pick} onMouseLeave={() => setHover(null)} style={{ cursor: "crosshair" }}>
          {ticks3(lo, hi).map((t, i) => (
            <g key={i}>
              <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="var(--line)" strokeWidth="1" />
              <text x={pad.l - 7} y={y(t) + 3.5} textAnchor="end" fontSize="10" fill="var(--faint)">{fmt(t)}</text>
            </g>
          ))}
          {metric !== "ratio" && lo < 0 && hi > 0 && (
            <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} stroke="var(--line2)" strokeWidth="1" />
          )}
          {metric !== "realized" && joinMark}

          {drawn.map((l, i) => {
            const c = LINE_COLOURS[i % LINE_COLOURS.length];
            const back = l.vals.filter((p) => !p.recorded);
            const fwd = l.vals.filter((p) => p.recorded);
            const bridge = back.length && fwd.length ? [back[back.length - 1], fwd[0]] : [];
            return (
              <g key={l.id}>
                {back.length > 1 && <path d={path(back)} fill="none" stroke={c} strokeWidth="1.6" strokeDasharray="5 4" opacity=".75" strokeLinejoin="round" />}
                {bridge.length === 2 && <path d={path(bridge)} fill="none" stroke={c} strokeWidth="1.6" strokeDasharray="5 4" opacity=".75" />}
                {fwd.length > 1 && <path d={path(fwd)} fill="none" stroke={c} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />}
                {fwd.length === 1 && <circle cx={x(fwd[0].d)} cy={y(fwd[0].v)} r="3" fill={c} />}
              </g>
            );
          })}

          {hover && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={H - pad.b} stroke="var(--line2)" strokeWidth="1" />
              {drawn.map((l, i) => {
                const p = l.vals.find((q) => q.d === hover);
                return p ? <circle key={l.id} cx={x(hover)} cy={y(p.v)} r="3.5" fill={LINE_COLOURS[i % LINE_COLOURS.length]} stroke="#fff" strokeWidth="1.5" /> : null;
              })}
            </g>
          )}
          {axisFoot}
        </svg>

        {hover && (
          <div className="chart-tip" style={{ left: `${(x(hover) / W) * 100}%` }}>
            <b>{longDay(hover)}</b>
            {drawn.map((l) => {
              const p = l.vals.find((q) => q.d === hover);
              return p ? (
                <span key={l.id} className="tip-row">
                  <i>{l.name}{p.recorded ? "" : " · rebuilt"}</i><b>{fmt(p.v)}</b>
                </span>
              ) : null;
            })}
          </div>
        )}
      </div>

      <p className="hist-note">
        {metric === "realized" ? (
          <>Money actually taken, running total, by the day each trade closed. Exact for
          every day on the chart — a closed trade carries its result and its timestamp, so
          there is nothing here that had to be reconstructed.</>
        ) : (
          <><b>Solid</b> is the daily record, written from your live figures, equity included.
          {" "}<b>Dashed</b> is rebuilt from your fills: lots and margin come out exact, but equity
          there is funding plus realized money only — nobody saved the prices you were marking
          open positions at, so RAMP will not invent them. A step at the marker is the method
          changing, not the account.</>
        )}
      </p>
    </div>
  );
}

/*
 * Winners and losers, per day.
 *
 * Counts, not money — the money is on the chart above. This answers a different question:
 * was that a day of one bad trade, or a day when nothing worked? Two days with the same
 * loss read very differently depending on the answer, and only one of them is a reason to
 * stop trading.
 *
 * Diverging rather than truly stacked: wins up, losses down, off a shared zero. Stacking
 * them in one column would make a 3-1 day and a 1-3 day the same height, which is exactly
 * the comparison somebody is here to make.
 */
/*
 * Winners and losers per day — counted, or weighed.
 *
 * The bars were always drawn exactly to scale. They were drawn to scale of the NUMBER of
 * trades, while the tooltip led with the day's money, and the two do not track each other:
 * twenty $200 losses is a towering bar and $4,000, six $1,000 losses is a third of the bar
 * and half as much again in money. Anybody reading the picture against the caption
 * reasonably concluded the picture was wrong.
 *
 * So it now says which it is drawing, and will draw the other. Money is the default,
 * because the tooltip's headline figure is money and a chart should be a picture of its own
 * caption.
 */
function WinLossDays({ pf, view }) {
  const [hover, setHover] = useState(null);
  const [byMoney, setByMoney] = useState(true);
  const closed = pf.book.closed.filter((c) => view === "all" || c.broker === view);
  const rows = useMemo(() => winLossByDay(closed), [closed]);

  if (!rows.length) return <div className="empty">No trades have been closed yet.</div>;

  // One pair of accessors, so every measurement below is in whichever unit is on show.
  const up = (r) => (byMoney ? r.won : r.wins);
  const dn = (r) => (byMoney ? r.lost : r.losses);
  const axis = (v) => (byMoney ? money(v) : String(v));

  const W = 760, H = 190, pad = { l: byMoney ? 54 : 34, r: 12, t: 14, b: 40 };
  const maxW = Math.max(byMoney ? 0.01 : 1, ...rows.map(up));
  const maxL = Math.max(byMoney ? 0.01 : 1, ...rows.map(dn));
  const top = pad.t, bottom = H - pad.b;
  // Zero sits proportionally, so one bad day does not squash every winning one flat.
  const zero = top + (bottom - top) * (maxW / (maxW + maxL));
  const yUp = (n) => zero - (zero - top) * (n / maxW);
  const yDn = (n) => zero + (bottom - zero) * (n / maxL);
  const days = rows.map((r) => r.d);
  const x = (d) => pad.l + (days.indexOf(d) * (W - pad.l - pad.r)) / Math.max(1, days.length - 1);
  const bw = Math.max(2, ((W - pad.l - pad.r) / Math.max(1, days.length)) * 0.6);

  const pick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round((((e.clientX - r.left) / r.width) * W - pad.l) / ((W - pad.l - pad.r) / Math.max(1, days.length - 1)));
    setHover(days[Math.max(0, Math.min(days.length - 1, i))]);
  };
  const h = hover ? rows.find((r) => r.d === hover) : null;

  return (
    <div>
      <div className="hist-legend">
        <span><i style={{ background: "var(--ok)" }} />{byMoney ? "Won" : "Winners"}</span>
        <span><i style={{ background: "var(--bad)" }} />{byMoney ? "Lost" : "Losers"}</span>
        <span style={{ marginLeft: "auto" }}>
          <button type="button" className="btn ghost" onClick={() => setByMoney((v) => !v)}
            title={byMoney
              ? "Bars sized by money won and lost. Switch to size them by the number of trades."
              : "Bars sized by the number of trades. Switch to size them by money — a day of many small losses is not the same as a day of few large ones."}>
            {byMoney ? "By money" : "By trade count"}
          </button>
        </span>
      </div>
      <div style={{ position: "relative" }}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" className="chart-svg"
          aria-label={`Winning and losing trades per day, ${longDay(days[0])} to ${longDay(days[days.length - 1])}`}
          onMouseMove={pick} onMouseLeave={() => setHover(null)} style={{ cursor: "crosshair" }}>
          <line x1={pad.l} x2={W - pad.r} y1={zero} y2={zero} stroke="var(--line2)" strokeWidth="1" />
          <text x={pad.l - 7} y={yUp(maxW) + 3.5} textAnchor="end" fontSize="10" fill="var(--faint)">{axis(maxW)}</text>
          <text x={pad.l - 7} y={zero + 3.5} textAnchor="end" fontSize="10" fill="var(--faint)">0</text>
          <text x={pad.l - 7} y={yDn(maxL) + 3.5} textAnchor="end" fontSize="10" fill="var(--faint)">{axis(maxL)}</text>

          {rows.map((r) => (
            <g key={r.d} opacity={hover && hover !== r.d ? 0.45 : 1}>
              {up(r) > 0 && <rect x={x(r.d) - bw / 2} y={yUp(up(r))} width={bw} height={Math.max(1, zero - yUp(up(r)))} fill="var(--ok)" />}
              {dn(r) > 0 && <rect x={x(r.d) - bw / 2} y={zero} width={bw} height={Math.max(1, yDn(dn(r)) - zero)} fill="var(--bad)" />}
            </g>
          ))}

          {hover && <line x1={x(hover)} x2={x(hover)} y1={top} y2={bottom} stroke="var(--line2)" strokeWidth="1" />}

          {dateTicks(days).map((d) => (
            <text key={d} x={x(d)} y={H - 22} fontSize="10" fill="var(--faint)"
              textAnchor={d === days[0] ? "start" : d === days[days.length - 1] ? "end" : "middle"}>{shortDay(d)}</text>
          ))}
          <text x={W - pad.r} y={H - 7} fontSize="9" textAnchor="end" fill="var(--faint)">
            {new Date(endOfDay(days[days.length - 1])).getFullYear()}
          </text>
        </svg>

        {h && (
          <div className="chart-tip" style={{ left: `${(x(h.d) / W) * 100}%` }}>
            <b>{longDay(h.d)}</b>
            {/* Both readings, always. The bar can only be drawn to one of them, and a
                trader comparing the picture with the caption needs to see which. */}
            <span className="tip-row ok"><i>Won</i><b>{h.wins} · {money(h.won)}</b></span>
            <span className="tip-row bad"><i>Lost</i><b>{h.losses} · {money(h.lost)}</b></span>
            {h.flat > 0 && <span className="tip-row"><i>Scratched</i><b>{h.flat}</b></span>}
            <span className="tip-row tip-total"><i>On the day</i><b>{signed(h.net)}</b></span>
          </div>
        )}
      </div>
      <p className="hist-note">
        {byMoney
          ? "Bars are the money won and lost each day, so a day of a few large losses outweighs a day of many small ones."
          : "Bars are the NUMBER of trades won and lost, not the money — twenty small losses tower over six large ones."}{" "}
        Booked on the day each trade closed, that being the day the money was decided.
        Only closed trades appear; an open position is not yet a winner or a loser.
      </p>
    </div>
  );
}


/*
 * Realized money, one row per day.
 *
 * The charts on this page answer "what shape is the book in". This answers a plainer
 * question a trader asks every evening — what did today make — and the one after it: what
 * has the month made so far. So the running total is beside the day, not in a separate tile.
 *
 * NET OF FEES, like every other realized figure here. `winLossByDay` sums the closed
 * trades' own P&L, which already carries their commission, and that agrees to the cent with
 * the realized ledger the top bar's "Today" is worked out from. Two figures on one screen
 * disagreeing about what a day made is the fastest way to lose a trader's trust in all of it.
 *
 * Days with nothing closed are absent rather than shown as zero. A flat row reads like a day
 * that was traded and made nothing, which is a different thing from a day off.
 */
function DailyPnl({ pf, settings, view }) {
  const [newestFirst, setNewestFirst] = useState(true);
  const [page, setPage] = useState(0);
  // Which days are open. A set, because opening one is no reason to close another —
  // comparing two days side by side is the point of opening them at all.
  const [open, setOpen] = useState(() => new Set());
  const closed = pf.book.closed.filter((c) => view === "all" || c.broker === view);
  const parts = useMemo(() => dayProducts(closed), [closed]);
  const bname = (id) => settings.brokers.find((b) => b.id === id)?.name || id;
  // Summed from the products that made the day, so the day and the rows under it can never
  // disagree about size.
  const lotsOn = (d) => (parts.get(d) || []).reduce((a, g) => a + g.lots, 0);
  // Shared with the CSV, so the file and the screen cannot say different things.
  const rows = useMemo(() => dailyRows(closed), [closed]);

  if (!rows.length) return <div className="empty">No trades have been closed yet.</div>;

  const ordered = newestFirst ? [...rows].reverse() : rows;
  /*
   * Twenty days to a page.
   *
   * A year of trading is 250 rows and nobody scrolls that to find last Tuesday. The totals
   * under the table stay the total of EVERY day, not of the page — a footer that quietly
   * re-totals itself as you page is how somebody reads a number off the screen, puts it in
   * a statement, and finds out later it was a fifth of the truth.
   */
  const PAGE = 20;
  const pages = Math.max(1, Math.ceil(ordered.length / PAGE));
  const at = Math.min(page, pages - 1);
  const from = at * PAGE;
  const shown = ordered.slice(from, from + PAGE);
  const flip = () => { setNewestFirst((v) => !v); setPage(0); };
  const toggle = (d) => setOpen((o) => { const n = new Set(o); n.has(d) ? n.delete(d) : n.add(d); return n; });
  const day = (k) => {
    const [y, m, d] = k.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" });
  };
  const best = rows.reduce((a, r) => (r.net > a.net ? r : a));
  const worst = rows.reduce((a, r) => (r.net < a.net ? r : a));
  const green = rows.filter((r) => r.net > 0).length;

  return (
    <>
      <div className="ph" style={{ background: "transparent", borderBottom: 0 }}>
        <span className="faint" style={{ fontSize: 11 }}>
          {rows.length} trading {rows.length === 1 ? "day" : "days"} · {green} up, {rows.length - green} down ·
          best {signed(best.net)} on {day(best.d)} · worst {signed(worst.net)} on {day(worst.d)}
        </span>
        <span style={{ display: "flex", gap: 6 }}>
          <button type="button" className="btn ghost" onClick={flip}>
            {newestFirst ? "Newest first" : "Oldest first"}
          </button>
          {/*
            * Every day and every product under it, not the twenty on screen. An export that
            * quietly gave you the current page would be found out by whoever adds up the
            * column, and only after it had gone somewhere.
            */}
          <button type="button" className="btn ghost" title="Every day and the products under it, oldest first, whatever is on screen"
            onClick={() => saveCsv(dailyCsv(closed, bname), `nexus_daily_pnl_${view === "all" ? "all" : bname(view).replace(/\W+/g, "-")}_${rows[0].d}_to_${rows[rows.length - 1].d}.csv`)}>
            Export CSV
          </button>
        </span>
      </div>
      <div className="tw tall">
        <table className="daily">
          <colgroup>
            <col style={{ width: "26%" }} /><col style={{ width: "9%" }} /><col style={{ width: "10%" }} />
            <col style={{ width: "8%" }} /><col style={{ width: "8%" }} /><col style={{ width: "19%" }} /><col style={{ width: "20%" }} />
          </colgroup>
          <thead><tr>
            <th className="txt">Date</th><th>Trades</th>
            <th title="Lots closed — the size of the round trips below, not lots traded, which would count both sides">Lots</th>
            <th>Won</th><th>Lost</th>
            <th>P&amp;L</th><th title="Realized money from the first trading day to this one, in date order — not from the top of the page">Running</th>
          </tr></thead>
          <tbody>
            {shown.map((r) => {
              const on = open.has(r.d);
              const prods = parts.get(r.d) || [];
              return (
                <React.Fragment key={r.d}>
                  <tr className="day" onClick={() => toggle(r.d)} aria-expanded={on}
                      title={on ? "Close this day" : "Open this day to see what it was made of"}>
                    <td className="txt"><span className="twist">›</span>{day(r.d)}</td>
                    <td>{r.trades}</td>
                    <td>{qty(lotsOn(r.d))}</td>
                    <td className={r.wins ? "ok" : "faint"}>{r.wins}</td>
                    <td className={r.losses ? "bad" : "faint"}>{r.losses}</td>
                    <td className={pc(r.net)}><b>{signed(r.net)}</b></td>
                    <td className={pc(r.run)}>{signed(r.run)}</td>
                  </tr>
                  {on && prods.map((g) => (
                    <tr key={g.key} className="part" style={{ background: "var(--panel2)" }}>
                      {/* The product name may be long and the column is fixed, so it is
                          allowed to wrap rather than widen the table or be cut off. */}
                      <td className="txt" style={{ paddingLeft: 24, whiteSpace: "normal" }}>
                        {g.product}
                        {view === "all" && <span className="faint" style={{ fontSize: 10, marginLeft: 5 }}>{bname(g.broker)}</span>}
                      </td>
                      <td className="dim">{g.trades}</td>
                      <td className="dim">{qty(g.lots)}</td>
                      <td className={g.wins ? "ok" : "faint"}>{g.wins}</td>
                      <td className={g.losses ? "bad" : "faint"}>{g.losses}</td>
                      <td className={pc(g.net)}>{signed(g.net)}</td>
                      <td />
                    </tr>
                  ))}
                </React.Fragment>
              );
            })}
          </tbody>
          <tfoot><tr className="total">
            <td className="txt">All {rows.length} days</td>
            <td>{rows.reduce((a, r) => a + r.trades, 0)}</td>
            <td>{qty(rows.reduce((a, r) => a + lotsOn(r.d), 0))}</td>
            <td className="ok">{rows.reduce((a, r) => a + r.wins, 0)}</td>
            <td className="bad">{rows.reduce((a, r) => a + r.losses, 0)}</td>
            <td className={pc(rows[rows.length - 1].run)}><b>{signed(rows[rows.length - 1].run)}</b></td>
            <td />
          </tr></tfoot>
        </table>
      </div>
      {pages > 1 && (
        <div className="pb" style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between", paddingTop: 8 }}>
          <span className="faint" style={{ fontSize: 11 }}>
            Showing {from + 1}–{Math.min(from + PAGE, ordered.length)} of {ordered.length} days ·
            the total above is every day, not this page
          </span>
          <span style={{ display: "flex", gap: 6 }}>
            <button type="button" className="btn ghost" disabled={at === 0} onClick={() => setPage(at - 1)}>
              {newestFirst ? "Newer" : "Earlier"}
            </button>
            <span className="faint" style={{ fontSize: 11, alignSelf: "center" }}>{at + 1} / {pages}</span>
            <button type="button" className="btn ghost" disabled={at >= pages - 1} onClick={() => setPage(at + 1)}>
              {newestFirst ? "Older" : "Later"}
            </button>
          </span>
        </div>
      )}
    </>
  );
}

/*
 * What the desk is charged, itemised, with the date of every charge.
 *
 * The question this answers is "what am I paying, and for what" — which the statements do not
 * answer on their own, because Orient's daily "Fee" column is a bucket: per-trade exchange and
 * clearing fees sit in it next to the monthly TT platform bill and the market-data feeds. On
 * 27 Oct 2026 "Fee" was 740.00 and none of it was trading. src/lib/charges.js does the splitting
 * and checks every day back against Orient's own Commission and Fee to the cent; this shows it.
 *
 * Read-only, like everything else built on the statements. Nothing here posts to the book.
 */
function ChargesPanel({ stmtRows, settings }) {
  const groups = useMemo(() => chargesFor(stmtRows), [stmtRows]);
  const keys = Object.keys(groups);
  const [picked, setPicked] = useState(null);
  const g = picked && groups[picked] ? picked : keys[0];
  const c = g ? groups[g] : null;
  const hidden = Boolean(settings.prefs?.hideFigures);
  // Standing costs are the ones a quiet month does not reduce, so they are worth seeing alone.
  const [onlyStanding, setOnlyStanding] = useState(false);
  const STANDING = useMemo(() => new Set(CATEGORIES.filter((x) => !x.trade).map((x) => x.key)), []);
  const day = (k) => (k ? new Date(`${k}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" }) : "—");
  /*
   * Shown to the cent, as the Statements tab shows statement figures to the cent.
   * cents() rounds to whole units, which turns an NFA fee of 0.04 into "$0" — a charge
   * reported as nothing. These are the broker's own figures and they reconcile to the
   * cent, so they are displayed that way.
   */
  const cents = (v, cur = "USD") => (v < 0 ? "-" : "") + symbolFor(cur) + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  if (!stmtRows?.length) return (
    <section className="panel">
      <div className="ph"><h2>What you're charged<span className="dim">commission, exchange fees, platform and market data</span></h2></div>
      <div className="empty">No statements opened yet. Open the daily statement zips on the Statements tab and every charge in them is itemised here, with its date.</div>
    </section>
  );
  if (!c || !c.byDate.length) return (
    <section className="panel">
      <div className="ph"><h2>What you're charged<span className="dim">commission, exchange fees, platform and market data</span></h2></div>
      <div className="empty">
        No charges found in the statements opened so far.
        {c?.problems?.length ? <div className="warn" style={{ marginTop: 8 }}>{c.problems[0]}</div> : null}
      </div>
    </section>
  );

  const lines = onlyStanding ? c.lines.filter((l) => STANDING.has(l.category)) : c.lines;
  const shownTotal = lines.reduce((t, l) => t + l.cost, 0);
  const csv = () => {
    const head = "Date,Heading,What it was,Cost (USD),From\n";
    const body = c.lines.map((l) => [l.date, l.label, `"${String(l.detail || "").replace(/"/g, '""')}"`, l.cost.toFixed(2), l.kind].join(",")).join("\n");
    const foot = `\n,,Total,${c.totals.total.toFixed(2)},`;
    saveCsv(head + body + foot, `nexus_charges_${g}_${c.dates.from}_to_${c.dates.to}.csv`);
  };

  return (
    <section className="panel">
      <div className="ph">
        <h2>What you're charged<span className="dim">{c.days} charged {c.days === 1 ? "day" : "days"} · {day(c.dates.from)} to {day(c.dates.to)}</span></h2>
        <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
          {keys.length > 1 && (
            <select className="in" value={g} onChange={(e) => setPicked(e.target.value)} aria-label="Account group" style={{ width: "auto" }}>
              {keys.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          )}
          <button type="button" className="btn ghost" onClick={() => setOnlyStanding((v) => !v)}
            title="Standing costs are the ones a quiet month does not reduce: platform, market data, MAP and anything Orient did not itemise">
            {onlyStanding ? "Standing costs only" : "All charges"}
          </button>
          <button type="button" className="btn ghost" onClick={csv} title="Every charge with its date, oldest first, whatever is on screen">Export CSV</button>
        </span>
      </div>

      {!hidden && <div className="strip">
        <div className="kpi"><label>Total charged</label><b className="bad">{cents(c.totals.total)}</b><span className="faint" style={{ fontSize: 11 }}>{day(c.dates.from)} to {day(c.dates.to)}</span></div>
        <div className="kpi"><label>Cost of trading</label><b>{cents(c.totals.trade)}</b><span className="faint" style={{ fontSize: 11 }}>commission, exchange, NFA</span></div>
        <div className="kpi"><label>Standing costs</label><b className={c.totals.standing > c.totals.trade ? "bad" : ""}>{cents(c.totals.standing)}</b><span className="faint" style={{ fontSize: 11 }}>platform, data, MAP, other</span></div>
        {CATEGORIES.filter((x) => Math.abs(c.totals[x.key]) > 0.0049).map((x) => (
          <div className="kpi hide-m" key={x.key}><label>{x.label}</label><b>{cents(c.totals[x.key])}</b></div>
        ))}
      </div>}

      {/*
        * The dates matter twice over, and they are not the same date.
        *
        * A charge's DATE is the day Orient took it; the PERIOD it covers is in Orient's own
        * wording in the "What it was" column — September's platform fee was taken on 27 Oct.
        * Showing only one of the two would answer the wrong question.
        */}
      <div className="ph" style={{ background: "transparent", borderBottom: 0 }}>
        <span className="faint" style={{ fontSize: 11 }}>
          The date is the day Orient took the charge · the period it covers is in Orient's own wording
          {/*
            * "Hide figures" means hidden, including here. This line used to print the
            * unitemised total whatever the switch said, so every amount on the panel was
            * blanked except this one — which rather defeats the switch.
            *
            * The FACT that some charges are not itemised stays either way: it is a thing to
            * know about the data, not a figure, and the same reasoning keeps the TNE/IM gauge
            * and its verdict on screen when the money is put away.
            */}
          {unitemisedNote(c.totals.other, { hidden, fmt: cents })}
        </span>
      </div>

      <div className="tw tall">
        {/* A plain table, not className="daily": that one is capped at 1180px for the
            narrow column it normally sits in, and this panel is full width. */}
        <table>
          <colgroup><col style={{ width: "16%" }} /><col style={{ width: "24%" }} /><col style={{ width: "42%" }} /><col style={{ width: "18%" }} /></colgroup>
          <thead><tr>
            <th className="txt">Date</th><th className="txt">Heading</th>
            <th className="txt" title="Orient's own description, which is where the period a charge covers is written down">What it was</th>
            <th>Cost</th>
          </tr></thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={`${l.date}|${l.category}|${l.detail}|${i}`}>
                <td className="txt">{day(l.date)}</td>
                <td className="txt">{l.label}{!STANDING.has(l.category) ? null : <span className="faint" style={{ fontSize: 10, marginLeft: 5 }}>standing</span>}</td>
                <td className="txt" style={{ whiteSpace: "normal" }}>
                  {l.detail}
                  {l.kind === "residual" && <span className="faint" style={{ fontSize: 10, marginLeft: 5 }}>no journal line for this day</span>}
                </td>
                {/* A charge is money out, so it is shown as a positive cost. A negative one is a
                    credit — there is a real commission rebate in the history — and it is marked. */}
                <td className={l.cost < 0 ? "ok" : ""}>{hidden ? "•••" : l.cost < 0 ? `${cents(l.cost)} credit` : cents(l.cost)}</td>
              </tr>
            ))}
          </tbody>
          {!hidden && <tfoot><tr>
            <td className="txt" colSpan={3}><b>{onlyStanding ? "Standing costs" : "Total charged"}</b>{onlyStanding ? <span className="faint" style={{ fontSize: 11, marginLeft: 6 }}>of {cents(c.totals.total)} in all</span> : null}</td>
            <td><b>{cents(shownTotal)}</b></td>
          </tr></tfoot>}
        </table>
      </div>

      {/*
        * Anything that stopped a file being read, or a day that does not add back to Orient's own
        * figures. Shown, never swallowed: a breakdown that quietly dropped a file would be a
        * smaller number that looked just as confident.
        */}
      {c.problems.length > 0 && (
        <div className="pb">
          <div className="signin-err warn">
            <b>{c.problems.length === 1 ? "One thing to know" : `${c.problems.length} things to know`}</b>
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              {c.problems.slice(0, 6).map((p, i) => <li key={i} style={{ fontSize: 12 }}>{p}</li>)}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}

function AnalysisTab({ pf, settings, setSettings, view, fills, stmtRows }) {
  const brokers = settings.brokers;
  const bname = (id) => brokers.find((b) => b.id === id)?.name || id;
  const closed = pf.book.closed.filter((c) => view === "all" || c.broker === view);
  const a = useMemo(() => analyse(closed), [closed]);
  const pct = (x) => (x === null ? "—" : `${(x * 100).toFixed(1)}%`);
  const ratio = (x) => (x === null ? "—" : !isFinite(x) ? "No losses" : x.toFixed(2));
  // The one preference, set by "Hide figures" in the header — which is on every tab.
  const hidden = Boolean(settings.prefs?.hideFigures);

  // Worth drawing before a single trade is closed: it answers "how much margin
  // was I carrying then", which is a question about open positions.
  const history = (
    <section className="panel">
      <div className="ph">
        <h2>Day by day<span className="dim">equity, margin, realized money and lots</span></h2>
        <span className="faint" style={{ fontSize: 11 }}>Recorded daily from today; earlier days rebuilt from your fills</span>
      </div>
      <div className="pb">
        <MarginHistory pf={pf} fills={fills} settings={settings} view={view} history={settings.history} />
      </div>
    </section>
  );

  const winLoss = (
    <section className="panel">
      <div className="ph">
        <h2>Winners and losers<span className="dim">per day</span></h2>
        <span className="faint" style={{ fontSize: 11 }}>Counted on the day each trade closed</span>
      </div>
      <div className="pb"><WinLossDays pf={pf} view={view} /></div>
    </section>
  );

  const daily = (
    <section className="panel">
      <div className="ph">
        <h2>Daily P&amp;L<span className="dim">realized money, one row per day</span></h2>
        <span className="faint" style={{ fontSize: 11 }}>Net of commission · booked on the day each trade closed</span>
      </div>
      <DailyPnl pf={pf} settings={settings} view={view} />
    </section>
  );

  const charges = <ChargesPanel stmtRows={stmtRows} settings={settings} />;

  if (!a.n) return (
    <>
      {history}
      {daily}
      {/* Worth showing before a single trade is closed: the platform and market-data bills
          arrive whether or not anything was traded, which is the point of seeing them apart. */}
      {charges}
      <section className="panel"><div className="ph"><h2>Analysis</h2></div>
        <div className="empty">No closed trades yet. Once trades are squared off, this page shows how the book has performed.</div>
      </section>
    </>
  );

  return (
    <>
      <section className="panel">
        <div className="ph">
          <h2>Performance<span className="dim">{a.n} closed trades · {qty(a.lots)} lots</span></h2>
          <span className="faint" style={{ fontSize: 11 }}>Realized money only — open positions are not counted</span>
        </div>
        {!hidden && <div className="strip">
          <div className="kpi"><label>Net realized P&amp;L</label><b className={pc(a.net)}>{signed(a.net)}</b></div>
          <div className="kpi"><label>Win rate</label><b>{pct(a.winRate)}</b><span className="faint" style={{ fontSize: 11 }}>{a.wins} won · {a.losses} lost</span></div>
          <div className="kpi"><label>Profit factor</label><b className={a.profitFactor !== null && a.profitFactor < 1 ? "bad" : a.profitFactor >= 1.5 ? "ok" : ""}>{ratio(a.profitFactor)}</b><span className="faint" style={{ fontSize: 11 }}>won ÷ lost</span></div>
          <div className="kpi"><label>Expectancy / trade</label><b className={pc(a.expectancy)}>{signed(a.expectancy || 0)}</b></div>
          <div className="kpi"><label>Average win</label><b className="ok">{money(a.avgWin)}</b></div>
          <div className="kpi"><label>Average loss</label><b className="bad">{money(-a.avgLoss)}</b></div>
          <div className="kpi"><label>Largest drawdown</label><b className={a.maxDD ? "bad" : ""}>{a.maxDD ? money(-a.maxDD) : "—"}</b><span className="faint" style={{ fontSize: 11 }}>peak to trough</span></div>
          <div className="kpi"><label>Typical hold</label><b>{holdTxt(a.medianHours)}</b><span className="faint" style={{ fontSize: 11 }}>median, open to close</span></div>
          <div className="kpi hide-m"><label>Longest streak</label><b><span className="ok">{a.winStreak}W</span> <span className="faint">/</span> <span className="bad">{a.lossStreak}L</span></b></div>
        </div>}
      </section>

      {/*
        One chart, one date axis.
        ------------------------
        The cumulative realized curve used to be its own panel plotted trade by trade,
        which meant two pictures of the same fortnight that could not be read against each
        other: a drawdown on one and the margin that caused it on the other, with no shared
        x to line them up. It is a metric on the chart above now, by date like everything
        else, and the peak and drawdown it used to caption are in the strip at the top.
      */}
      <div className="grid-charts">
        {history}
        {winLoss}
      </div>

      {/*
        * The daily table, with the two breakdowns in the width it was not using.
        *
        * They answer the same question at different ranges — what did each day do, and what
        * has each product and month done — so reading one against the other is the point,
        * and it could not be done with the breakdowns below the fold.
        */}
      <div className="grid-daily">
        {daily}
        <div className="side-col">
          <section className="panel">
            <div className="ph"><h2>By product</h2></div>
            <div className="pb"><DivergingBars rows={a.byProduct.map((g) => ({ key: g.key, value: g.net, sub: `${g.trades} ${g.trades === 1 ? "trade" : "trades"} · ${pct(g.trades ? g.wins / g.trades : null)} won` }))} /></div>
          </section>
          <section className="panel">
            <div className="ph"><h2>By month<span className="dim">closed</span></h2></div>
            <div className="pb"><DivergingBars rows={a.byMonth.map((g) => ({ key: monthName(g.key), value: g.net, sub: `${g.trades} ${g.trades === 1 ? "trade" : "trades"}` }))} /></div>
          </section>
        </div>
      </div>


      {/*
        * The charges, below the day-by-day table and above the product detail.
        *
        * It sits here because it answers the question the P&L above provokes — a month's net is
        * one number, and "of which 740 was the platform" is the next thing anybody asks — and
        * because it is about money leaving the account, not about how trades performed.
        */}
      {charges}

      <section className="panel">
        <div className="ph"><h2>Product detail</h2></div>
        <div className="tw">
          <table>
            <thead><tr><th className="txt">Product</th><th>Trades</th><th>Lots</th><th>Won</th><th>Win rate</th><th>Gross won</th><th>Gross lost</th><th>Profit factor</th><th>Net</th></tr></thead>
            <tbody>
              {a.byProduct.map((g) => (
                <tr key={g.key}>
                  <td className="txt"><b>{g.key}</b></td><td>{g.trades}</td><td>{qty(g.lots)}</td><td>{g.wins}</td>
                  <td>{pct(g.trades ? g.wins / g.trades : null)}</td>
                  <td className="ok">{money(g.gw)}</td><td className="bad">{money(-g.gl)}</td>
                  <td className={g.gl > 0 && g.gw / g.gl < 1 ? "bad" : ""}>{ratio(g.gl > 0 ? g.gw / g.gl : (g.gw > 0 ? Infinity : null))}</td>
                  <td className={pc(g.net)}><b>{signed(g.net)}</b></td>
                </tr>
              ))}
              <tr className="total"><td className="txt">All products</td><td>{a.n}</td><td>{qty(a.lots)}</td><td>{a.wins}</td><td>{pct(a.winRate)}</td>
                <td className="ok">{money(a.grossWin)}</td><td className="bad">{money(-a.grossLoss)}</td><td>{ratio(a.profitFactor)}</td>
                <td className={pc(a.net)}><b>{signed(a.net)}</b></td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="ph"><h2>Biggest wins and losses</h2>
          <span className="faint" style={{ fontSize: 11 }}>up to five each way</span></div>
        <div className="tw">
          <table>
            <thead><tr><th className="txt">Product</th><th>Side</th><th>Lots</th><th>Entry</th><th>Exit</th><th>Opened</th><th>Closed</th><th>P&amp;L</th></tr></thead>
            <tbody>
              {a.topWins.map((x, i) => <BigTrade key={`w${i}`} x={x} />)}
              {a.topWins.length > 0 && a.topLosses.length > 0 && <tr className="sep-row"><td colSpan={8}></td></tr>}
              {a.topLosses.map((x, i) => <BigTrade key={`l${i}`} x={x} />)}
              {!a.topWins.length && !a.topLosses.length && <tr><td colSpan={8} className="txt faint">No closed trades yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
