/*
 * An MT5 "Trade History Report", read into something the rest of Nexus can use.
 *
 * The file is a spreadsheet of a printed page rather than a data export: section titles
 * sit in a cell of their own, headers repeat column names (Positions has Time and Price
 * TWICE — opened, then closed), and the foot of a section can be a totals line that looks
 * like a row and is not one. So nothing here keys off a row number. Sections are found by
 * their title, columns by their position within the section, and a row counts only if it
 * carries a ticket.
 *
 * Pure: a sheet of cells goes in, a report comes out. No network, no file reading, no
 * browser — which is how it can be proved against the real report in a check script.
 */

/** The section titles this reads. Anything else in the file is left alone. */
const POSITIONS = "positions";
const ORDERS = "orders";

const text = (v) => String(v ?? "").trim();
const isBlank = (row) => !row || row.every((c) => text(c) === "");

/** A section title is alone on its row: one filled cell, and it names a section. */
function titleOf(row) {
  if (!row) return null;
  const filled = row.map(text).filter(Boolean);
  if (filled.length !== 1) return null;
  const name = filled[0].toLowerCase();
  return name === POSITIONS || name === ORDERS || name === "deals" || name === "results" ? name : null;
}

const toNumber = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = text(v).replace(/\u2212/g, "-").replace(/[\s,]/g, "");
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/**
 * MT5 writes volume as a plain number in Positions and as "0.1 / 0.1" (filled / ordered)
 * in Orders. Only the filled part is a position.
 */
const toVolume = (v) => {
  const s = text(v);
  if (s.includes("/")) return toNumber(s.split("/")[0]);
  return toNumber(s);
};

/**
 * `900001 (USD, 1:500, Example-Server, real)` — the account line.
 *
 * The leverage is read and reported, never applied. What margin a broker actually holds is
 * a commercial fact about an agreement, and a parser that quietly adopts the number printed
 * on a report would silently change every risk figure on the screen the day a broker
 * reprints it differently.
 */
export function parseAccountLine(value) {
  const s = text(value);
  const head = /^(\S+)/.exec(s);
  const inside = /\(([^)]*)\)/.exec(s);
  const parts = inside ? inside[1].split(",").map((p) => p.trim()) : [];
  const lev = parts.map((p) => /^1\s*:\s*(\d+)$/.exec(p)).find(Boolean);
  return {
    account: head ? head[1] : "",
    currency: parts.find((p) => /^[A-Z]{3}$/.test(p)) ?? "",
    leverage: lev ? Number(lev[1]) : null,
    server: parts.find((p) => /-/.test(p) && !/^1\s*:/.test(p)) ?? "",
    kind: parts.find((p) => /^(real|demo|contest)$/i.test(p))?.toLowerCase() ?? "",
  };
}

/**
 * The `Label:` / value pairs — Account, Period, Balance, Credit Facility, Equity, …
 *
 * The value is the next NON-EMPTY cell, not the next cell.
 *
 * MT5 merges these across several columns, so the report reads `Account:` in column A and
 * `900001 (USD, 1:500, …)` in column D with two empty cells between. Taking column B gives
 * a confident empty string for every field in the header and the balance block — an account
 * with no number, an equity of nothing — and none of it looks like a parsing failure on the
 * screen. It looks like a report that was blank.
 */
function labelled(rows) {
  const out = {};
  for (const row of rows ?? []) {
    for (let i = 0; i < (row?.length ?? 0); i++) {
      const label = text(row[i]);
      if (!label.endsWith(":")) continue;
      const key = label.slice(0, -1).trim().toLowerCase();
      if (!key || key in out) continue;
      let j = i + 1;
      while (j < row.length && text(row[j]) === "") j += 1;
      // Stop at the next label: `Balance:` with nothing after it is empty, not the value of
      // whatever happens to be written further along the row.
      if (j < row.length && !text(row[j]).endsWith(":")) out[key] = row[j];
    }
  }
  return out;
}

/**
 * Read one report.
 *
 * `rows` is the sheet as an array of arrays, exactly as a spreadsheet reader hands it over.
 * Returns the account, the two sections this cares about, and the balance block.
 */
export function parseMt5Report(rows = []) {
  const head = labelled(rows.slice(0, 12));
  const account = parseAccountLine(head["account"]);

  /*
   * Where each section starts and stops.
   *
   * A section runs to the next title, not to the next blank row: MT5 puts a blank line
   * inside a section often enough that stopping on one loses rows, and losing a position is
   * losing a trade.
   */
  const bounds = [];
  for (let i = 0; i < rows.length; i++) {
    const name = titleOf(rows[i]);
    if (name) {
      if (bounds.length) bounds[bounds.length - 1].end = i;
      bounds.push({ name, start: i + 1, end: rows.length });
    }
  }

  const section = (name) => {
    const found = bounds.find((b) => b.name === name);
    if (!found) return { header: [], body: [] };
    let h = found.start;
    while (h < found.end && isBlank(rows[h])) h += 1;
    return { header: (rows[h] ?? []).map(text), body: rows.slice(h + 1, found.end) };
  };

  /*
   * Columns by index, not by name.
   *
   * Positions names two different columns "Time" and two more "Price" — the opening pair
   * and the closing pair. A lookup by name takes the first of each and maps every close to
   * its own open, which reads as a set of trades that never moved.
   */
  const P = { openedAt: 0, id: 1, symbol: 2, side: 3, volume: 4, openPrice: 5, closedAt: 8, closePrice: 9, commission: 10, swap: 11, profit: 12 };
  const O = { openedAt: 0, id: 1, symbol: 2, side: 3, volume: 4, price: 5, filledAt: 8, state: 9, comment: 11 };

  const positionsRaw = section(POSITIONS);
  const ordersRaw = section(ORDERS);

  /*
   * A row is a trade only if its ticket is a number.
   *
   * The foot of a section is a totals line — the Deals section's is a running balance with
   * no Deal id — and it sits in the rows like any other. Ingesting one double-counts the
   * period, which on this very report would have added a second copy of the month's loss.
   */
  const ticketed = (body, idx) => body.filter((r) => toNumber(r?.[idx]) !== null);

  const positions = ticketed(positionsRaw.body, P.id).map((r) => ({
    id: text(r[P.id]),
    openedAt: text(r[P.openedAt]),
    symbol: text(r[P.symbol]),
    side: text(r[P.side]).toLowerCase(),
    volume: toVolume(r[P.volume]) ?? 0,
    openPrice: toNumber(r[P.openPrice]),
    closedAt: text(r[P.closedAt]),
    closePrice: toNumber(r[P.closePrice]),
    commission: toNumber(r[P.commission]) ?? 0,
    swap: toNumber(r[P.swap]) ?? 0,
    profit: toNumber(r[P.profit]) ?? 0,
  }));

  const orders = ticketed(ordersRaw.body, O.id).map((r) => ({
    id: text(r[O.id]),
    openedAt: text(r[O.openedAt]),
    symbol: text(r[O.symbol]),
    side: text(r[O.side]).toLowerCase(),
    volume: toVolume(r[O.volume]),
    filledAt: text(r[O.filledAt]),
    state: text(r[O.state]).toLowerCase(),
    comment: text(r[O.comment]),
  }));

  const money = labelled(rows);
  const period = text(head["period"]);
  const dates = /^(\d{4}\.\d{2}\.\d{2})\s*-\s*(\d{4}\.\d{2}\.\d{2})$/.exec(period);

  return {
    name: text(head["name"]),
    broker: text(head["broker"]),
    exportedAt: text(head["date"]),
    from: dates ? dates[1] : "",
    to: dates ? dates[2] : "",
    ...account,
    balance: toNumber(money["balance"]),
    credit: toNumber(money["credit facility"]),
    floating: toNumber(money["floating p/l"]),
    equity: toNumber(money["equity"]),
    freeMargin: toNumber(money["free margin"]),
    positions,
    orders,
  };
}

/** Does this sheet look like an MT5 history report at all? */
export function isMt5Report(rows = []) {
  const first = rows.slice(0, 4).map((r) => (r ?? []).map(text).join(" ")).join(" ").toLowerCase();
  return first.includes("trade history report") || (first.includes("account:") && rows.some((r) => titleOf(r) === POSITIONS));
}

/**
 * Equity, and what of it is the trader's own.
 *
 * The credit facility is the broker's money, lent against the account. MT5 counts it in
 * Equity, which is right for margin — the broker will hold margin against it — and wrong
 * for the question "what would be left if the facility were withdrawn". Both are returned
 * because both are true and they are not the same number: on the December report, equity
 * is $4,685.88 and own funds are MINUS $314.12.
 */
export function fundsOf(report) {
  const balance = report?.balance ?? 0;
  const credit = report?.credit ?? 0;
  const equity = report?.equity ?? balance + credit + (report?.floating ?? 0);
  /*
   * Rounded, because 4685.88 - 5000 is -314.1199999999999 in binary floating point and
   * these are dollars. An unrounded subtraction of two money figures reaches the screen as
   * a number with twelve decimal places on it, which reads as a bug in the arithmetic
   * rather than in the formatting — and reads that way to the person whose account it is.
   */
  const ownFunds = Math.round((equity - credit) * 100) / 100;
  return { equity, credit, ownFunds, balance };
}

/*
 * Opening the file the trader picked.
 *
 * Kept at the bottom and kept thin: everything above is pure and provable against a fixture,
 * and this is the part that needs a browser. The workbook reader is a large library, so it is
 * fetched only when somebody actually picks a report — the same arrangement the CSV importer
 * uses, for the same reason.
 */
export async function openMt5File(file) {
  const buf = await file.arrayBuffer();
  const XLSX = await import("@e965/xlsx");
  const wb = XLSX.read(buf, { type: "array" });

  /*
   * `raw: false` — the text as the sheet DISPLAYS it, matching what the CSV importer asks
   * for. MT5 writes a price as "3 667.09", thousands separated by a space, so the reading
   * above has to survive that; it is checked against both readings of this very report in
   * scripts/mt5-report-check.mjs.
   */
  let sheet = null;
  for (const name of wb.SheetNames) {
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: "" });
    if (isMt5Report(aoa)) { sheet = aoa; break; }
  }
  if (!sheet) {
    throw Object.assign(new Error(`${file.name} is not an MT5 history report — no sheet in it has one.`), { code: "NOT_MT5" });
  }

  // Trailing empty cells, dropped before the sheet is kept: they are a third of the file and
  // carry nothing. The rows themselves are untouched.
  const trimmed = sheet.map((row) => {
    const r = [...row];
    while (r.length && String(r[r.length - 1] ?? "").trim() === "") r.pop();
    return r;
  });

  const h = await crypto.subtle.digest("SHA-256", buf);
  const sum = [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { checksum: sum, fileName: file.name, sheet: trimmed, report: parseMt5Report(trimmed) };
}

/** A report as it is stored, and back again. The sheet is the part that matters. */
export const toStoredMt5 = ({ checksum, fileName, sheet, report }) => ({
  checksum,
  file_name: fileName,
  account: report.account || null,
  broker: report.broker || null,
  currency: report.currency || null,
  leverage: report.leverage,
  period_from: report.from ? report.from.replace(/\./g, "-") : null,
  period_to: report.to ? report.to.replace(/\./g, "-") : null,
  balance: report.balance, credit: report.credit, equity: report.equity,
  sheet,
});

export const fromStoredMt5 = (row) => ({
  checksum: row.checksum,
  fileName: row.file_name,
  sheet: row.sheet ?? [],
  report: parseMt5Report(row.sheet ?? []),
});

/* ------------------------------------------------ one upload, both stores

 * The fills a report's closed positions imply.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * Nexus kept MT5 data in two places that did not know about each other. The
 * spreads panel read uploaded REPORTS; the book, the P&L and the cumulative
 * table read FILLS. So the same .xlsx had to be dropped in twice — once on
 * Statements to get spreads, once on Fills to get P&L — and a trader who did
 * it once got half an answer with nothing on screen saying which half.
 *
 * Worse, the Fills importer discards the Comment column, which is the only
 * thing in an MT5 report that says which trades were spreads. So the obvious
 * door was also the lossy one.
 *
 * One upload now writes both: the sheet is kept for pairing, and these fills
 * go to the book. The report stays the source of truth — these are derived
 * from it and can be derived again.
 *
 * Each closed position becomes TWO fills, an open and a close, because that
 * is what a position is and it is what the book matches against. The ticket
 * rides along in `position`, so the book pairs the close to its own open
 * rather than against a running average.
 *
 * `ref` is built from the account and the ticket, NOT from a line number or
 * a timestamp. The same report uploaded twice therefore produces the same
 * refs and the importer keeps one copy — which is exactly the duplication
 * that put one December's trades into this database twice.
 */
/**
 * The Nexus account id for one MT5 login.
 *
 * ---------------------------------------------------------------------------
 * WHY EVERY MT5 LOGIN IS ITS OWN ACCOUNT
 * ---------------------------------------------------------------------------
 * A desk running this algo has several MT5 logins — the placing system wants leg A on one
 * and leg B on another, and a trader may run more besides. They are SEPARATE ACCOUNTS at
 * the broker: separate money, separate margin, separate statements.
 *
 * Put their fills on one Nexus account and the book nets them against each other. Long gold
 * on one login and short gold on another reads as flat, so the margin tied up vanishes from
 * the screen and a close can be matched against an opening price from an account that never
 * held it — which gives every closed trade a wrong P&L while the total still looks right.
 *
 * This is not hypothetical: three logins went in under one id before this existed, and the
 * screen showed a single figure for all of them, with no way to tell that one account had
 * lost an order of magnitude more than another.
 *
 * Spreads still pair ACROSS logins — that is what `:A` and `:B` are for, and spreadsAcross()
 * pools every uploaded report. Pairing spanning accounts and accounting keeping them apart
 * are not in tension: one is a trade, the other is whose money is at risk.
 */
export const mt5BrokerId = (account) => {
  const a = String(account ?? "").trim();
  return a ? `mt5:${a}` : "mt5";
};

/** What that account is called on screen. */
export const mt5BrokerName = (account) => {
  const a = String(account ?? "").trim();
  return a ? `MT5 · ${a}` : "MT5";
};

export function fillsFromMt5Report(report, { brokerId = null } = {}) {
  const account = String(report?.account ?? "").trim();
  const broker = brokerId || mt5BrokerId(account);
  const out = [];

  for (const p of report?.positions ?? []) {
    const ticket = String(p?.id ?? "").trim();
    const side = String(p?.side ?? "").trim().toLowerCase();
    const qty = Number(p?.volume);
    if (!ticket || !(qty > 0) || (side !== "buy" && side !== "sell")) continue;

    const openTs = mt5TimeIso(p.openedAt);
    const closeTs = mt5TimeIso(p.closedAt);
    if (!openTs) continue;

    const opened = side === "buy" ? "Buy" : "Sell";
    const closed = side === "buy" ? "Sell" : "Buy";
    const key = `mt5|${account || "?"}|${ticket}`;

    out.push({
      ts: openTs, broker, product: String(p.symbol ?? "").trim(),
      side: opened, qty, price: Number(p.openPrice), fee: 0,
      ref: `${key}|open`, account: account || null, position: ticket,
      source: "mt5-report", order_id: ticket, is_leg: false,
    });

    /*
     * A position with no closing time is still open. Its entry is a real fill and belongs
     * in the book; inventing a close for it would book a profit that has not happened.
     */
    if (!closeTs || !Number.isFinite(Number(p.closePrice))) continue;

    /*
     * Commission and swap go on the CLOSE, once.
     *
     * Splitting them across the two fills, or putting them on both, would double what the
     * trade cost — and the book reads fees straight into realised P&L, so it would show up
     * as a worse month rather than as a bug.
     */
    out.push({
      ts: closeTs, broker, product: String(p.symbol ?? "").trim(),
      side: closed, qty, price: Number(p.closePrice),
      fee: Number((Number(p.commission || 0) + Number(p.swap || 0)).toFixed(6)),
      ref: `${key}|close`, account: account || null, position: ticket,
      source: "mt5-report", order_id: ticket, is_leg: false,
    });
  }
  return out;
}

/** MT5's dotted stamp as an ISO string, or null. */
function mt5TimeIso(value) {
  const m = /^(\d{4})\.(\d{2})\.(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(value ?? "").trim());
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0))).toISOString();
}

/**
 * What the report says it made, against what the book makes of these fills.
 *
 * The report states a profit per position. The book works one out from the prices and the
 * contract size — so the two agreeing is a check on the contract size, and the two
 * DISAGREEING is the loudest possible signal that it is wrong. A size out by a factor of ten
 * produces a P&L out by a factor of ten with every price on screen still correct, which is
 * the kind of error nobody spots by reading.
 */
export function statedProfit(report) {
  return Math.round((report?.positions ?? [])
    .reduce((t, p) => t + Number(p.profit || 0) + Number(p.commission || 0) + Number(p.swap || 0), 0) * 100) / 100;
}
