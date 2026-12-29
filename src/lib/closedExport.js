/*
 * Taking the closed trades off the screen: a total, a CSV, and a page that prints.
 *
 * ---------------------------------------------------------------------------
 * WHAT LEAVES IS WHAT WAS ON SCREEN
 * ---------------------------------------------------------------------------
 * Every function here is handed the ALREADY FILTERED rows, and each one writes down which
 * filter produced them. A file that quietly held the whole book when the screen showed one
 * week is the kind of thing nobody notices until the figure is in a statement — and the same
 * mistake in reverse, an export that gave the page instead of the range, is why the daily
 * table's export says so on the button.
 *
 * ---------------------------------------------------------------------------
 * TWO AUDIENCES, TWO FORMS OF THE SAME NUMBERS
 * ---------------------------------------------------------------------------
 * The CSV carries RAW values — ISO timestamps, plain numbers, no currency symbols and no
 * thousands separators — because its reader is a spreadsheet, and a formatted number is a
 * number somebody has to clean before they can add it up.
 *
 * The printable page carries the FORMATTED strings the screen already showed, passed in
 * rather than worked out again here, so the paper and the screen cannot disagree about a
 * figure. This module lays them out and escapes them; it does not decide what they say.
 */

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/*
 * A closed trade's key, for remembering which rows are open.
 *
 * Not the row's index: the index is a position in a filtered list, so changing the broker or
 * the dates would leave whichever trade now sits at that position expanded instead — a row
 * opening by itself as you narrow a date range. A trade is pinned by its broker, product,
 * both timestamps and the broker's own order ids, which together do not repeat.
 */
export const closedKey = (c) =>
  [c?.broker, c?.product, c?.side, c?.openTs, c?.closeTs, (c?.openOrders || []).join("+"), (c?.closeOrders || []).join("+")].join("|");

// ---------------------------------------------------------------------------
// The total
// ---------------------------------------------------------------------------

const n = (v) => (Number.isFinite(+v) ? +v : 0);
const r2 = (v) => +v.toFixed(2);

/*
 * What the rows on screen add up to. Summed from the SAME rows the table draws, so the
 * footer and the column above it can never disagree.
 */
export function closedTotals(rows) {
  const list = rows || [];
  const pnl = list.reduce((t, c) => t + n(c.pnl), 0);
  const fees = list.reduce((t, c) => t + n(c.fees), 0);
  const lots = list.reduce((t, c) => t + n(c.qty), 0);
  const wins = list.filter((c) => n(c.pnl) > 0).length;
  const losses = list.filter((c) => n(c.pnl) < 0).length;
  return {
    trades: list.length,
    lots: +lots.toFixed(4),
    pnl: r2(pnl),
    fees: r2(fees),
    wins,
    losses,
    // Scratches are neither, and counting them as losses would quietly worsen every win rate.
    flat: list.length - wins - losses,
    winRate: list.length ? wins / list.length : null,
  };
}

// ---------------------------------------------------------------------------
// Saying which trades these are
// ---------------------------------------------------------------------------

/*
 * The filter in words, for the top of a file somebody opens three months later.
 *
 * Dates are the CLOSE date, because that is what the screen filters on — the day the money
 * was decided. Saying just "1 Dec to 29 Dec" would leave a reader to assume it meant the
 * opens, and several trades on this very screen opened in one month and closed in the next.
 */
export function filterLabel(filter = {}, { brokerName = (b) => b } = {}) {
  const parts = [];
  if (filter.broker) parts.push(brokerName(filter.broker));
  if (filter.product) parts.push(filter.product);
  if (filter.from && filter.to) parts.push(filter.from === filter.to ? `closed on ${filter.from}` : `closed ${filter.from} to ${filter.to}`);
  else if (filter.from) parts.push(`closed on or after ${filter.from}`);
  else if (filter.to) parts.push(`closed on or before ${filter.to}`);
  return parts.length ? parts.join(" · ") : "All closed trades";
}

// A file name that says what is in it and sorts by date.
export function closedFileName(filter = {}, ext = "csv", { brokerName = (b) => b, now = new Date() } = {}) {
  const slug = (s) => String(s || "").trim().replace(/[^\w]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
  const bits = ["nexus-closed-trades"];
  if (filter.broker) bits.push(slug(brokerName(filter.broker)));
  if (filter.product) bits.push(slug(filter.product));
  if (filter.from || filter.to) bits.push(`${filter.from || "start"}_to_${filter.to || (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 10)}`);
  else bits.push((now instanceof Date ? now : new Date(now)).toISOString().slice(0, 10));
  return `${bits.filter(Boolean).join("_")}.${ext}`;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

const cell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/*
 * "Row" first, so a spread's legs can travel with it.
 *
 * A closed spread is one line of money and two or more fills underneath it, and on screen
 * those legs are what the little arrow opens. Without a column saying which kind of line
 * this is, a leg in a spreadsheet is indistinguishable from a trade — and summing the P&L
 * column would then count the parent twice. "Row" is first so sorting or filtering on it is
 * the obvious thing to do, and so a reader meets it before any figure.
 */
export const CSV_COLUMNS = ["Row", "Broker", "Product", "Side", "Lots", "Entry", "Exit", "Opened", "Closed", "Fees", "Realized P&L"];

/*
 * The filtered trades as a spreadsheet.
 *
 * Raw values on purpose (see the header). The first line names the filter, so the file still
 * says what it covers once it has been renamed, mailed on and opened by somebody else; the
 * last line is the total, which is the figure most of this is opened for.
 */
export function closedCsv(rows, { filter = {}, brokerName = (b) => b, now = new Date(), legsOf = null } = {}) {
  const list = rows || [];
  const t = closedTotals(list);
  const when = (now instanceof Date ? now : new Date(now)).toISOString();
  const expanded = legsOf ? list.filter((c) => { const l = legsOf(c); return (l?.entry?.length || 0) + (l?.exit?.length || 0) > 0; }).length : 0;
  const head = [
    `# Nexus RAMP — closed trades`,
    `# ${filterLabel(filter, { brokerName })}`,
    `# ${t.trades} trade${t.trades === 1 ? "" : "s"}, exported ${when}`,
    // Said out loud, because a file with legs and one without are the same columns and a
    // different number of rows, and whoever opens it later will not remember which they took.
    expanded
      ? `# Spread legs included for ${expanded} of ${t.trades} trade${t.trades === 1 ? "" : "s"}. Only the "Trade" rows carry P&L — legs are the fills underneath them.`
      : `# Trade rows only. To include each spread's legs, expand them on screen (Expand all) and export again.`,
    `# Dates are the broker's, in ISO 8601. Fees and P&L are in the account's currency.`,
  ].join("\n");
  /*
   * Rounded on the way out, because these are divisions.
   *
   * A trade's P&L is a sum of products and its average entry is a total over a quantity, so
   * in binary floating point 1116.80 arrives as 1116.799999999998 — true to the arithmetic
   * and useless in a spreadsheet, where it is what the cell shows and what anybody reading
   * over a shoulder sees. Money to the cent, prices to six places (further than any contract
   * here is quoted, so nothing real is lost), lots to four.
   */
  const money2 = (v) => r2(n(v));
  const price6 = (v) => (v === null || v === undefined ? "" : +n(v).toFixed(6));
  const lots4 = (v) => +n(v).toFixed(4);
  /*
   * A leg sits on the side it was filled on: an entry leg's price and time go in the Entry
   * and Opened columns, an exit leg's in Exit and Closed. The screen spans one cell across
   * both pairs, which reads fine with the trade directly above it but would be a guess in a
   * spreadsheet, where the rows can be sorted apart.
   *
   * A leg carries NO P&L and no fees. The money is the parent trade's, and repeating it on
   * the legs would double every total the moment somebody selected the column.
   */
  const legRow = (c, g, side) => [
    `${side} leg`, brokerName(c.broker), g.product, g.side, lots4(g.qty),
    side === "Entry" ? price6(g.price) : "", side === "Exit" ? price6(g.price) : "",
    side === "Entry" ? g.ts : "", side === "Exit" ? g.ts : "", "", "",
  ];
  const body = list.flatMap((c) => {
    const out = [[
      "Trade", brokerName(c.broker), c.product, c.side, lots4(c.qty), price6(c.avgEntry), price6(c.avgExit),
      c.openTs, c.closeTs, money2(c.fees), money2(c.pnl),
    ]];
    const l = legsOf ? legsOf(c) : null;
    for (const g of l?.entry || []) out.push(legRow(c, g, "Entry"));
    for (const g of l?.exit || []) out.push(legRow(c, g, "Exit"));
    return out;
  }).map((r) => r.map(cell).join(","));
  const foot = ["", `Total,,,,${t.lots},,,,,${t.fees},${t.pnl}`].join("\n");
  return [head, CSV_COLUMNS.join(","), ...body].join("\n") + foot + "\n";
}

// ---------------------------------------------------------------------------
// The printable page
// ---------------------------------------------------------------------------

const esc = (v) => String(v === null || v === undefined ? "" : v)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/*
 * A self-contained page, for the browser's own "Save as PDF".
 *
 * No PDF library. The browser already has a typesetter that handles page breaks, repeating
 * table headings and the paper size the trader actually uses, and a library here would be
 * several hundred kilobytes shipped to everyone so that one button can produce a worse
 * looking A4 than the browser does for nothing.
 *
 * Everything is inline: the window this opens into has no stylesheet of ours, and a print
 * that silently lost its styling would be found out at the printer.
 *
 * `rows` are arrays of strings ALREADY FORMATTED by the screen; `align` says which columns
 * are numeric so figures line up on the decimal rather than ragging left.
 */
export function closedPrintHtml({
  title = "Closed trades",
  brand = "Nexus RAMP",
  subtitle = "",
  meta = [],
  columns = [],
  align = [],
  rows = [],
  totalRow = null,
  note = "",
} = {}) {
  const th = columns.map((c, i) => `<th class="${align[i] ? "num" : "txt"}">${esc(c)}</th>`).join("");
  const tr = (cells, cls = "") =>
    `<tr${cls ? ` class="${cls}"` : ""}>${cells.map((v, i) => `<td class="${align[i] ? "num" : "txt"}">${esc(v)}</td>`).join("")}</tr>`;
  // A row is either an array of cells, or { cells, cls } when it needs its own styling —
  // a spread's legs are set in grey beneath their trade, as they are on screen.
  const body = rows.map((r) => (Array.isArray(r) ? tr(r) : tr(r?.cells || [], r?.cls || ""))).join("");
  const foot = totalRow ? `<tfoot>${tr(totalRow, "total")}</tfoot>` : "";
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  @page { size: A4 landscape; margin: 14mm 12mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 11px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #111827; }
  header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px;
           border-bottom: 2px solid #111827; padding-bottom: 8px; margin-bottom: 12px; }
  .brand { display: flex; align-items: center; gap: 8px; }
  .mark { width: 22px; height: 22px; border-radius: 5px; background: #111827; color: #fff;
          font-weight: 700; font-size: 13px; display: flex; align-items: center; justify-content: center; }
  .brand b { font-size: 15px; letter-spacing: .2px; }
  h1 { font-size: 13px; margin: 2px 0 0; font-weight: 600; }
  .sub { color: #4b5563; font-size: 11px; margin-top: 2px; }
  .meta { text-align: right; color: #4b5563; font-size: 10px; line-height: 1.5; }
  table { width: 100%; border-collapse: collapse; }
  /* So every page of a long range carries its column headings. */
  thead { display: table-header-group; }
  tfoot { display: table-row-group; }
  tr { page-break-inside: avoid; }
  th, td { padding: 4px 6px; border-bottom: 1px solid #e5e7eb; }
  th { text-align: left; font-size: 9px; text-transform: uppercase; letter-spacing: .5px; color: #4b5563;
       border-bottom: 1px solid #9ca3af; }
  th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
  tbody tr:nth-child(even) { background: #f9fafb; }
  /* A spread's legs, set beneath their trade: lighter, smaller, and indented, so the eye
     reads the money first and the fills underneath it as detail. A leg keeps a hairline
     rule so the two legs of one spread still separate. */
  tbody tr.leg td { color: #6b7280; font-size: 9.5px; border-bottom-color: #f3f4f6; }
  tbody tr.leg td:first-child { padding-left: 14px; font-style: italic; }
  tbody tr.leg + tr:not(.leg) td { border-top: 1px solid #d1d5db; }
  tfoot .total td { border-top: 2px solid #111827; border-bottom: 0; font-weight: 700; padding-top: 6px; }
  footer { margin-top: 10px; color: #6b7280; font-size: 9px; border-top: 1px solid #e5e7eb; padding-top: 6px; }
  /* The paper gets its margin from @page; the window somebody looks at first does not,
     and a preview whose figures run into the edge of the glass reads as broken. */
  @media screen { body { padding: 18px 22px; } }
  @media print { body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
</style></head>
<body>
<header>
  <div>
    <div class="brand"><div class="mark">N</div><b>${esc(brand)}</b></div>
    <h1>${esc(title)}</h1>
    ${subtitle ? `<div class="sub">${esc(subtitle)}</div>` : ""}
  </div>
  <div class="meta">${meta.map((m) => esc(m)).join("<br>")}</div>
</header>
<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody>${foot}</table>
${note ? `<footer>${esc(note)}</footer>` : ""}
</body></html>`;
}
