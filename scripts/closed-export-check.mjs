import { closedKey, closedTotals, closedCsv, closedFileName, filterLabel, closedPrintHtml, CSV_COLUMNS } from '../src/lib/closedExport.js';
let fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want)); }
  else console.log('ok  ', name);
};

// Trades copied in shape from the Closed tab, with the figures off that screen.
const t = (over = {}) => ({
  broker: 'orient', product: 'Jan27 HO-CL Crack', side: 'Short', qty: 1,
  avgEntry: 55.73, avgExit: 55.4368, openTs: '2026-12-15T20:10:00.000Z', closeTs: '2026-12-16T07:33:00.000Z',
  fees: 0, pnl: 293, openOrders: ['80670001'], closeOrders: ['80670002'], ...over,
});
const bname = (id) => ({ orient: 'Orient', mt5: 'MT5' })[id] || id;

/* --------------------------------------------------------------------
 * Which row is open
 * ------------------------------------------------------------------ */
eq('two different trades do not share a key',
  closedKey(t()) === closedKey(t({ closeTs: '2026-12-29T11:34:00.000Z' })), false);
eq('the same trade keys the same twice', closedKey(t()), closedKey(t()));
eq('…and it does not depend on where it sits in the list',
  closedKey(t()) === closedKey({ ...t(), pnl: 999 }), true);
// Two trades of the same product on the same day, told apart by the broker's order ids —
// an index would have opened whichever one happened to be at that position after filtering.
eq('same product, same day, different orders are different trades',
  closedKey(t({ openOrders: ['A'] })) === closedKey(t({ openOrders: ['B'] })), false);
eq('a trade with nothing in it still keys without throwing', typeof closedKey(undefined), 'string');

/* --------------------------------------------------------------------
 * The total
 * ------------------------------------------------------------------ */
{
  // The December rows from the screen, to the cent.
  const rows = [t({ pnl: 7100, qty: 1 }), t({ pnl: 902 }), t({ pnl: -90 }), t({ pnl: 290 }), t({ pnl: -540 }), t({ pnl: 293 })];
  const sums = closedTotals(rows);
  eq('the P&L adds up', sums.pnl, 7955);
  eq('the trades are counted', sums.trades, 6);
  eq('wins and losses are counted apart', [sums.wins, sums.losses], [4, 2]);
  eq('the lots add up', sums.lots, 6);
  eq('the win rate is of the rows shown', sums.winRate, 4 / 6);
}
{
  // A scratch is neither a win nor a loss. Counting it as a loss would quietly worsen every
  // win rate on a screen that also reports the win rate.
  const sums = closedTotals([t({ pnl: 100 }), t({ pnl: 0 }), t({ pnl: -50 })]);
  eq('a scratch is counted apart from losses', [sums.wins, sums.losses, sums.flat], [1, 1, 1]);
  eq('…and the total is still right', sums.pnl, 50);
}
eq('fees add up as their own figure', closedTotals([t({ fees: -1.4 }), t({ fees: -0.35 })]).fees, -1.75);
eq('no rows is a zero total, not a crash', closedTotals([]).pnl, 0);
eq('…and no win rate to report', closedTotals([]).winRate, null);
eq('no list at all is not an error', closedTotals(undefined).trades, 0);
eq('a missing P&L counts as nothing, not NaN', closedTotals([t({ pnl: undefined }), t({ pnl: 10 })]).pnl, 10);
// Floating point: 0.1 + 0.2 must not reach a statement as 0.30000000000000004.
eq('the total is money, to the cent', closedTotals([t({ pnl: 0.1 }), t({ pnl: 0.2 })]).pnl, 0.3);

/* --------------------------------------------------------------------
 * Saying which trades these are
 * ------------------------------------------------------------------ */
eq('no filter says so', filterLabel({}, { brokerName: bname }), 'All closed trades');
eq('a date range, named as the CLOSE date',
  filterLabel({ from: '2026-12-01', to: '2026-12-29' }, { brokerName: bname }), 'closed 2026-12-01 to 2026-12-29');
eq('one day reads as one day, not a range',
  filterLabel({ from: '2026-12-15', to: '2026-12-15' }, { brokerName: bname }), 'closed on 2026-12-15');
eq('an open-ended range', filterLabel({ from: '2026-12-01' }, { brokerName: bname }), 'closed on or after 2026-12-01');
eq('…the other way', filterLabel({ to: '2026-12-29' }, { brokerName: bname }), 'closed on or before 2026-12-29');
eq('the broker is named, not its id',
  filterLabel({ broker: 'orient', from: '2026-12-01', to: '2026-12-29' }, { brokerName: bname }),
  'Orient · closed 2026-12-01 to 2026-12-29');
eq('and the product', filterLabel({ broker: 'orient', product: 'Jan27 HO-CL Crack' }, { brokerName: bname }),
  'Orient · Jan27 HO-CL Crack');

eq('the file name carries the range',
  closedFileName({ broker: 'orient', from: '2026-12-01', to: '2026-12-29' }, 'csv', { brokerName: bname }),
  'nexus-closed-trades_orient_2026-12-01_to_2026-12-29.csv');
eq('…and falls back to the day it was taken',
  closedFileName({}, 'csv', { brokerName: bname, now: new Date('2026-12-29T10:00:00Z') }),
  'nexus-closed-trades_2026-12-29.csv');
eq('a product with spaces and a slash is still a legal file name',
  closedFileName({ product: 'CL Feb27 - BZ Feb27 Inter-Product' }, 'pdf', { brokerName: bname, now: new Date('2026-12-29T10:00:00Z') }),
  'nexus-closed-trades_cl-feb27-bz-feb27-inter-product_2026-12-29.pdf');

/* --------------------------------------------------------------------
 * CSV
 * ------------------------------------------------------------------ */
{
  const rows = [t({ pnl: 7100 }), t({ pnl: -90, product: 'NG Jan27-Feb27 Calendar' })];
  const csv = closedCsv(rows, { filter: { broker: 'orient', from: '2026-12-01', to: '2026-12-29' }, brokerName: bname, now: new Date('2026-12-29T10:00:00Z') });
  const lines = csv.trim().split('\n');
  eq('it says what it covers, in the file itself', lines[1], '# Orient · closed 2026-12-01 to 2026-12-29');
  eq('…and how many trades that was', lines[2], '# 2 trades, exported 2026-12-29T10:00:00.000Z');
  eq('the columns are the screen\'s', lines[5], CSV_COLUMNS.join(','));
  eq('every line says which kind of row it is', lines[6].split(',')[0], 'Trade');
  eq('the broker is named, not its id', lines[6].split(',')[1], 'Orient');
  eq('timestamps go out raw, for a spreadsheet to read',
    lines[6].split(',')[7], '2026-12-15T20:10:00.000Z');
  eq('P&L goes out as a plain number — no symbol, no separator', lines[6].split(',').pop(), '7100');
  eq('the last line is the total', lines[lines.length - 1], 'Total,,,,2,,,,,0,7010');
  eq('with no legs asked for, the file says how to get them',
    /expand them on screen/.test(csv), true);
}

/* --------------------------------------------------------------------
 * The expanded view: a spread's legs travelling with their trade
 * ------------------------------------------------------------------ */
{
  const leg = (product, side, price, ts) => ({ product, side, qty: 1, price, ts });
  const trade = t({ product: 'Jan27 HO-CL Crack', pnl: 293 });
  const legs = {
    entry: [leg('HO Jan27', 'B', 2.1234, '2026-12-15T20:10:00.000Z'), leg('CL Jan27', 'S', 58.42, '2026-12-15T20:10:00.000Z')],
    exit: [leg('HO Jan27', 'S', 2.1501, '2026-12-16T07:33:00.000Z'), leg('CL Jan27', 'B', 58.9, '2026-12-16T07:33:00.000Z')],
  };
  const csv = closedCsv([trade], { brokerName: bname, legsOf: () => legs, now: new Date('2026-12-29T10:00:00Z') });
  const lines = csv.trim().split('\n');
  const data = lines.slice(6, lines.length - 1);
  eq('the trade comes first, then its legs', data.map((l) => l.split(',')[0]),
    ['Trade', 'Entry leg', 'Entry leg', 'Exit leg', 'Exit leg']);
  eq('the file says the legs are in it', /Spread legs included for 1 of 1 trade/.test(csv), true);
  eq('…and that only the trade rows carry P&L', /Only the "Trade" rows carry P&L/.test(csv), true);

  const entry = data[1].split(',');
  eq('an entry leg\'s price sits in the Entry column, not the Exit one', [entry[5], entry[6]], ['2.1234', '']);
  eq('…and its time in Opened, not Closed', [entry[7], entry[8]], ['2026-12-15T20:10:00.000Z', '']);
  const exit = data[3].split(',');
  eq('an exit leg\'s sit on the other side', [exit[5], exit[6], exit[7], exit[8]],
    ['', '2.1501', '', '2026-12-16T07:33:00.000Z']);
  eq('a leg names the instrument that actually filled', entry[2], 'HO Jan27');

  /*
   * The one that matters: a leg carries no P&L and no fees. Repeating the trade's money on
   * its legs would double every total the moment somebody selected the column — and the
   * figure would look plausible, which is the dangerous kind of wrong.
   */
  eq('a leg carries no P&L', data.slice(1).map((l) => l.split(',').pop()), ['', '', '', '']);
  eq('…and no fees either', data.slice(1).map((l) => l.split(',')[9]), ['', '', '', '']);
  eq('so the total still counts the trade once', lines[lines.length - 1], 'Total,,,,1,,,,,0,293');
}
{
  // Legs follow what is expanded on screen, so a folded trade sends none.
  const csv = closedCsv([t()], { brokerName: bname, legsOf: () => null });
  eq('a folded trade exports no legs', csv.trim().split('\n').filter((l) => /leg,/.test(l)).length, 0);
  const some = closedCsv([t({ pnl: 1 }), t({ pnl: 2, openOrders: ['X'] })], {
    brokerName: bname,
    legsOf: (c) => (c.openOrders[0] === 'X' ? { entry: [{ product: 'CL Jan27', side: 'B', qty: 1, price: 58.4, ts: '2026-12-15T20:10:00.000Z' }], exit: [] } : null),
  });
  eq('…and a mixed screen exports only the expanded one\'s',
    /Spread legs included for 1 of 2 trades/.test(some), true);
}
{
  /*
   * A trade's P&L is a sum of products and its average entry is a total over a quantity, so
   * both arrive with binary floating-point noise. 1116.799999999998 is true to the
   * arithmetic and useless in the spreadsheet cell this is opened in. Found in a real
   * export, not imagined.
   */
  const csv = closedCsv([t({ pnl: 1116.799999999998, fees: -0.3500000001, qty: 2.0000001, avgEntry: 33.291800000000002 })], { brokerName: bname });
  const row = csv.trim().split('\n')[6].split(',');
  eq('P&L goes out to the cent, not to fifteen places', row[10], '1116.8');
  eq('…so do fees', row[9], '-0.35');
  eq('lots are not ragged either', row[4], '2');
  eq('…and a price keeps its real precision without the noise', row[5], '33.2918');
  eq('the rounded rows still add to the rounded total',
    closedCsv([t({ pnl: 1116.799999999998 }), t({ pnl: 219.99999999999974 })], { brokerName: bname }).trim().split('\n').pop(),
    'Total,,,,2,,,,,0,1336.8');
}
{
  // A product name with a comma in it would otherwise shift every column after it.
  const csv = closedCsv([t({ product: 'CL Dec26, Jan27' })], { brokerName: bname });
  eq('a comma in a product name is quoted', /"CL Dec26, Jan27"/.test(csv), true);
  const quoted = closedCsv([t({ product: 'say "hi"' })], { brokerName: bname });
  eq('…and a quote is doubled', /"say ""hi"""/.test(quoted), true);
}
eq('an empty export still names its columns and totals nothing',
  closedCsv([], { brokerName: bname }).trim().split('\n').pop(), 'Total,,,,0,,,,,0,0');

/* --------------------------------------------------------------------
 * The printable page
 * ------------------------------------------------------------------ */
{
  const html = closedPrintHtml({
    title: 'Closed trades',
    subtitle: 'Orient · closed 2026-12-01 to 2026-12-29',
    meta: ['Exported 29 Dec 2026', '6 trades'],
    columns: ['Product', 'Side', 'Lots', 'Realized P&L'],
    align: [false, false, true, true],
    rows: [['Jan27 HO-CL Crack', 'Short', '1', '+$7,100.00']],
    totalRow: ['Total', '', '6', '+$7,955.00'],
    note: 'Realized P&L only.',
  });
  eq('it is a whole document, not a fragment', html.startsWith('<!DOCTYPE html>'), true);
  eq('it carries the brand the app uses', /Nexus RAMP/.test(html), true);
  eq('it says which trades it covers', /closed 2026-12-01 to 2026-12-29/.test(html), true);
  eq('the heading repeats on every page of a long range', /thead \{ display: table-header-group; \}/.test(html), true);
  eq('figures line up on the right', /<td class="num">\+\$7,100\.00<\/td>/.test(html), true);
  eq('…and names do not', /<td class="txt">Jan27 HO-CL Crack<\/td>/.test(html), true);
  eq('the total is set apart', /<tfoot>.*class="total".*<\/tfoot>/s.test(html), true);
  eq('the styling travels with it, since the print window has none of ours', /<style>/.test(html), true);
}
{
  // A product name is the trader's data, not markup. Writing it into the page unescaped
  // would be a hole, and at best would silently drop part of the name on the paper.
  const html = closedPrintHtml({ columns: ['Product'], rows: [['<script>alert(1)</script>']] });
  eq('a row cannot inject markup into the printed page', /<script>alert/.test(html), false);
  eq('…it is shown as text', /&lt;script&gt;alert\(1\)&lt;\/script&gt;/.test(html), true);
  const amp = closedPrintHtml({ columns: ['P&L'], rows: [['A & B']] });
  eq('an ampersand survives as an ampersand', /A &amp; B/.test(amp), true);
}
// The element, not the word: the stylesheet mentions tfoot whether or not there is one.
eq('no total row is simply no footer', /<tfoot>/.test(closedPrintHtml({ columns: ['A'], rows: [['x']] })), false);
eq('an empty table still prints a page', closedPrintHtml({}).includes('<tbody></tbody>'), true);

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
