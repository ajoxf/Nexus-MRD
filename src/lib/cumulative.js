/*
 * One table: every broker, what it was given, and what it did with it.
 *
 * The desk trades across Orient (via TT), MT5 and OKX, and until now the only way to answer
 * "how did the month go" was to add three screens up by hand. This is that sum, for a date
 * range the trader picks.
 *
 * Pure: ledger entries and account settings go in, rows come out. No database, no clock of
 * its own — "the range" is always given, never assumed from today, so the same inputs
 * always produce the same table.
 */

const n = (v) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const round2 = (x) => Math.round(n(x) * 100) / 100;

/**
 * Is this ledger entry inside the range?
 *
 * Both ends are INCLUSIVE, and `to` means the whole of that day.
 *
 * A trader who picks 1–31 December means December, and a range that stops at midnight on
 * the 31st silently drops the last day's trading — the busiest day of the month, on the
 * screen that is supposed to total the month. `to` is therefore pushed to the end of its
 * day before anything is compared.
 */
export function inRange(ts, from, to) {
  const t = new Date(ts).getTime();
  if (!Number.isFinite(t)) return false;
  if (from) {
    const a = new Date(from).getTime();
    if (Number.isFinite(a) && t < a) return false;
  }
  if (to) {
    const b = endOfDay(to);
    if (b !== null && t > b) return false;
  }
  return true;
}

/** The last millisecond of a day, given a date or a `YYYY-MM-DD`. */
export function endOfDay(day) {
  const d = new Date(day);
  if (!Number.isFinite(d.getTime())) return null;
  // A bare YYYY-MM-DD parses as UTC midnight; anything else keeps whatever it carried.
  const plain = /^\d{4}-\d{2}-\d{2}$/.test(String(day).trim());
  if (plain) return Date.parse(`${String(day).trim()}T23:59:59.999Z`);
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

/**
 * The summary, one row per account plus a total.
 *
 * `accounts`  [{ id, name, capital, currency }]
 * `realized`  the book's realised ledger: [{ ts, broker, pnl, fee }]. Fee entries carry
 *             `fee: true` and a NEGATIVE pnl — that is the book's own convention, and it
 *             means the fees column and the net column cannot drift apart.
 * `charges`   statement charges not in the fill ledger (market data, platform), as
 *             [{ ts, broker, amount }] with amount POSITIVE for a cost.
 * `openPnl`   { brokerId: unrealised } as it stands now. Not filtered by date: an open
 *             position has no closing date to filter on.
 */
export function summaryRows({ accounts = [], realized = [], charges = [], openPnl = {}, from = null, to = null } = {}) {
  const rows = accounts.map((a, i) => {
    const mine = realized.filter((r) => (r.broker || "default") === a.id && inRange(r.ts, from, to));

    /*
     * Fees are already inside the realised ledger, as negative entries.
     *
     * So NET is the straight sum and GROSS is net minus the fees — not the other way round.
     * Adding a separately-counted fee total onto a net figure would charge the desk twice,
     * and the error would look like a bad month rather than like a bug.
     */
    const net = mine.reduce((t, r) => t + n(r.pnl), 0);
    const fillFees = mine.filter((r) => r.fee).reduce((t, r) => t + n(r.pnl), 0);

    // Statement charges are a cost stated positive, so they come OFF.
    const stmt = charges
      .filter((c) => (c.broker || "default") === a.id && inRange(c.ts, from, to))
      .reduce((t, c) => t + n(c.amount), 0);

    const fees = round2(fillFees - stmt);
    const netAfter = round2(net - stmt);
    const gross = round2(netAfter - fees);
    const capital = n(a.capital);

    return {
      id: a.id,
      name: a.name || a.id,
      currency: a.currency || "USD",
      capital: round2(capital),
      gross,
      fees,
      net: netAfter,
      open: round2(n(openPnl[a.id])),
      /*
       * Return on capital, and null rather than zero when there is no capital.
       *
       * Dividing by nothing gives Infinity, and a screen showing "∞%" beside a real P&L is
       * one a person stops trusting. An account with no capital set has no return to show
       * until they set one, and saying so is the honest answer.
       */
      returnPct: capital > 0 ? round2((netAfter / capital) * 100) : null,
      trades: mine.filter((r) => !r.fee).length,
    };
  });

  /*
   * ONE CURRENCY, OR NO TOTAL.
   *
   * Adding rupees to dollars produces a number that looks authoritative and means nothing,
   * and somebody could size a position on it. Where the accounts disagree, the total is
   * withheld and says why — the same rule the rest of the desk follows.
   */
  const currencies = [...new Set(rows.map((r) => r.currency))];
  const mixed = currencies.length > 1;
  const sum = (f) => round2(rows.reduce((t, r) => t + f(r), 0));
  const capital = sum((r) => r.capital);

  const total = mixed
    ? { mixed: true, currencies, capital: null, gross: null, fees: null, net: null, open: null, returnPct: null }
    : {
        mixed: false,
        currencies,
        capital,
        gross: sum((r) => r.gross),
        fees: sum((r) => r.fees),
        net: sum((r) => r.net),
        open: sum((r) => r.open),
        returnPct: capital > 0 ? round2((sum((r) => r.net) / capital) * 100) : null,
        trades: rows.reduce((t, r) => t + r.trades, 0),
      };

  return { rows, total };
}

/**
 * The months a ledger covers, newest first, as `{ key: "2026-12", label: "Dec 26" }`.
 *
 * Offered as a shortcut beside the date boxes, because "last month" is the range a desk
 * actually asks for and typing two dates to get it is the kind of friction that stops a
 * screen being used.
 */
export function monthsIn(entries = []) {
  const seen = new Map();
  for (const e of entries) {
    const d = new Date(e?.ts);
    if (!Number.isFinite(d.getTime())) continue;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    if (!seen.has(key)) {
      seen.set(key, {
        key,
        label: `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`,
        from: `${key}-01`,
        to: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10),
      });
    }
  }
  return [...seen.values()].sort((a, b) => b.key.localeCompare(a.key));
}
