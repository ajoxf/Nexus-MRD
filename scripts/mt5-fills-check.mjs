import { readFileSync } from 'node:fs';
import { parseMt5Report, fillsFromMt5Report, statedProfit } from '../src/lib/mt5Report.js';
import { computeBook } from '../src/lib/positions.js';

/*
 * One upload, both stores.
 *
 * Nexus kept MT5 data in two places that did not know about each other: the spreads panel
 * read uploaded REPORTS, while the book and every P&L figure read FILLS. The same file had
 * to be dropped in twice, and the obvious door - the Fills importer - was the lossy one,
 * because it discards the Comment column that says which trades were spreads.
 *
 * These are the checks on the derived fills: that they are the trades the report describes,
 * that the book makes the report's own P&L out of them, and that uploading the same report
 * again adds nothing.
 */
const sheet = JSON.parse(readFileSync(new URL('./fixtures/mt5-report-sheet.json', import.meta.url), 'utf8'));
const report = parseMt5Report(sheet);

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want));
  } else { pass++; console.log('ok  ', name); }
};

const fills = fillsFromMt5Report(report);

eq('eighteen closed positions make thirty-six fills', fills.length, 36);
eq('every one is tagged as coming from a report',
   [...new Set(fills.map((f) => f.source))], ['mt5-report']);
eq('and lands on the MT5 account', [...new Set(fills.map((f) => f.broker))], ['mt5']);

/*
 * A position is an open and a close, and the close is the OTHER side. Getting this backwards
 * leaves the book holding double the position and closing nothing.
 */
const first = fills.filter((f) => f.position === '1904471');
eq('the 14 Dec gold position is two fills', first.length, 2);
eq('opened short, closed long', first.map((f) => f.side), ['Sell', 'Buy']);
eq('at the report\u2019s own prices', first.map((f) => f.price), [3709.96, 3714.59]);
eq('for the report\u2019s own quantity', [...new Set(first.map((f) => f.qty))], [0.1]);
eq('carrying the MT5 ticket, so the close matches its own open',
   [...new Set(first.map((f) => f.position))], ['1904471']);

/*
 * THE CHECK THAT MATTERS.
 *
 * The report states a profit per position. The book works one out from the prices and the
 * contract size. The two agreeing proves the contract size; the two disagreeing is the
 * loudest signal available that it is wrong - a size out by a factor of ten gives a P&L out
 * by a factor of ten with every price on screen still correct.
 */
const SIZES = { 'GOLD_FEB27.a': 100, 'GOLDG27.r': 100, 'SILVER_MAR27.a': 5000 };
const book = computeBook(fills, (broker, product) => SIZES[product] ?? 0, () => 'fifo');
const realised = Math.round(book.realized.reduce((t, r) => t + r.pnl, 0) * 100) / 100;

eq('the report states what it made', statedProfit(report), -129.90);
eq('and the book makes the same of these fills', realised, -129.90);
eq('every position closed, so nothing is left open', book.open.length, 0);
eq('eighteen closed trades', book.closed.length, 18);

/*
 * A wrong contract size is caught by the same comparison, which is the point of keeping the
 * report's stated figure beside the derived one rather than trusting either alone.
 */
const wrong = computeBook(fills, () => 1000, () => 'fifo');
const wrongTotal = Math.round(wrong.realized.reduce((t, r) => t + r.pnl, 0) * 100) / 100;
eq('with the default size the book does NOT agree with the report', wrongTotal === -129.90, false);

/*
 * THE SAME REPORT TWICE.
 *
 * `ref` is built from the account and the MT5 ticket, never from a row number or the moment
 * of import - so a second upload produces the same refs and the importer keeps one copy.
 * This is precisely the duplication that put one December's trades into the live database
 * twice, under two different broker accounts.
 */
const again = fillsFromMt5Report(report);
eq('re-reading the report gives identical refs', again.map((f) => f.ref), fills.map((f) => f.ref));
eq('and every ref is unique within the report', new Set(fills.map((f) => f.ref)).size, fills.length);
eq('the account is in the ref, so two accounts never collide',
   fills[0].ref.startsWith('mt5|900001|'), true);

const otherAccount = fillsFromMt5Report({ ...report, account: '900002' });
eq('the same ticket on another account is a different fill',
   otherAccount[0].ref === fills[0].ref, false);

/*
 * An open position is an entry and no exit. Inventing a close for it would book a profit
 * that has not happened.
 */
const stillOpen = fillsFromMt5Report({
  account: '900001',
  positions: [{ id: '42', symbol: 'GOLDG27.r', side: 'buy', volume: 0.1,
                openedAt: '2026.12.29 10:00:00', openPrice: 3600, closedAt: '', closePrice: null,
                commission: 0, swap: 0, profit: 0 }],
});
eq('an open position makes one fill, not two', stillOpen.length, 1);
eq('and it is the entry', stillOpen[0].side, 'Buy');

/*
 * Commission and swap go on the close, ONCE. On both, or split, and the trade costs double -
 * and the book reads fees straight into realised P&L, so it shows up as a worse month.
 */
const costed = fillsFromMt5Report({
  account: '900001',
  positions: [{ id: '43', symbol: 'GOLDG27.r', side: 'buy', volume: 0.1,
                openedAt: '2026.12.29 10:00:00', openPrice: 3600,
                closedAt: '2026.12.29 11:00:00', closePrice: 3610,
                commission: -7, swap: -3, profit: 100 }],
});
eq('the opening fill carries no cost', costed[0].fee, 0);
eq('the closing fill carries commission and swap together', costed[1].fee, -10);

eq('a position with no ticket is skipped, not guessed at',
   fillsFromMt5Report({ positions: [{ id: '', symbol: 'X', side: 'buy', volume: 1, openedAt: '2026.12.29 10:00:00' }] }).length, 0);
eq('and so is one with an unreadable time',
   fillsFromMt5Report({ positions: [{ id: '9', symbol: 'X', side: 'buy', volume: 1, openedAt: '29/12/2026' }] }).length, 0);
eq('an empty report makes no fills', fillsFromMt5Report({}).length, 0);

console.log(fail ? `\n${fail} FAILED (${pass} passed)` : `\nall ${pass} passed`);
process.exit(fail ? 1 : 0);
