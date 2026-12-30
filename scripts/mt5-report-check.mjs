import { readFileSync } from 'node:fs';
import { parseMt5Report, parseAccountLine, isMt5Report, fundsOf } from '../src/lib/mt5Report.js';
import { spreadsFrom, legMargin, spreadMargin, peakMargin, instrumentsIn } from '../src/lib/mt5Spreads.js';

/*
 * Reading an MT5 report, proved against the real one.
 *
 * The fixture is a real report's sheet as a spreadsheet reader hands it over - cells, not
 * objects - so what is tested here is the parsing itself and not a tidied copy of its
 * output. Holder, account number, broker and server are replaced; every figure is the
 * report's own.
 *
 * Every expected figure is the report's own: its balance block, its account line, its
 * eighteen positions and the -$129.90 at the foot. Where a number is NOT the report's, it
 * says so and says where it came from.
 */
const sheet = JSON.parse(readFileSync(new URL('./fixtures/mt5-report-sheet.json', import.meta.url), 'utf8'));

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want));
  } else { pass++; console.log('ok  ', name); }
};

// ------------------------------------------------------------------- the account line

eq('the account line is picked apart', parseAccountLine('900001 (USD, 1:500, Example-Server, real)'),
   { account: '900001', currency: 'USD', leverage: 500, server: 'Example-Server', kind: 'real' });
eq('a demo account says so', parseAccountLine('7 (EUR, 1:30, X-Demo, demo)').kind, 'demo');
eq('a line with no bracket does not throw', parseAccountLine('900001').account, '900001');
eq('nor does an empty one', parseAccountLine('').leverage, null);

// --------------------------------------------------------------------- the real report

eq('the sheet is recognised', isMt5Report(sheet), true);
eq('and a random sheet is not', isMt5Report([['Date', 'Price'], ['2026.01.01', 1]]), false);

const r = parseMt5Report(sheet);

eq('the broker is read', r.broker, 'Example Brokers Ltd.');
eq('the account too', r.account, '900001');
eq('with its currency', r.currency, 'USD');
eq('and the period', [r.from, r.to], ['2026.12.14', '2026.12.30']);

/*
 * THE LEVERAGE IS READ, NOT APPLIED.
 *
 * The report says 1:500. The trader says margin is held at 100x. Those differ by a factor
 * of five on every risk figure in the product, so this parser reports what the file says
 * and the margin maths below takes its leverage from the trader instead. Adopting the
 * printed number silently is the mistake this test exists to prevent.
 */
eq('the printed leverage is reported as read', r.leverage, 500);

eq('eighteen positions', r.positions.length, 18);
eq('thirty-six orders', r.orders.length, 36);

/*
 * A totals line is not a trade.
 *
 * The foot of the Deals section is a running balance with no Deal id, sitting among the
 * rows like any other. Counting it would add a second copy of the month's loss - so rows
 * are kept only when their ticket is a number.
 */
eq('no untickted row got in', r.positions.filter((p) => !/^\d+$/.test(p.id)).length, 0);
eq('nor into the orders', r.orders.filter((o) => !/^\d+$/.test(o.id)).length, 0);

eq('the first position is read whole', r.positions[0], {
  id: '1904471', openedAt: '2026.12.14 16:40:23', symbol: 'GOLD_FEB27.a', side: 'sell',
  volume: 0.1, openPrice: 3709.96, closedAt: '2026.12.14 16:51:01', closePrice: 3714.59,
  commission: 0, swap: 0, profit: -46.3,
});

/*
 * Positions names TWO columns "Time" and TWO "Price" - opened, then closed. Read by name,
 * every close takes its own open's values and the whole report reads as trades that never
 * moved. Read by position, they are different numbers, which is what this checks.
 */
eq('the close is the close, not a second copy of the open',
   [r.positions[0].openPrice, r.positions[0].closePrice], [3709.96, 3714.59]);
eq('and the closing time is the closing time',
   r.positions[0].closedAt !== r.positions[0].openedAt, true);

eq('an order\u2019s volume is the filled part of "0.1 / 0.1"', r.orders[0].volume, 0.1);
eq('and its comment survives', r.orders[0].comment, 'LADDER0002-8eb6:A');

eq('the positions add to the report total',
   Math.round(r.positions.reduce((t, p) => t + p.profit + p.commission + p.swap, 0) * 100) / 100, -129.90);

// ------------------------------------------------------------------ the balance block

eq('balance', r.balance, -314.12);
eq('credit facility', r.credit, 5000);
eq('equity', r.equity, 4685.88);
eq('free margin', r.freeMargin, 4685.88);

/*
 * The expensive distinction.
 *
 * MT5 counts the broker's credit facility in Equity, which is right for margin and wrong
 * for "what is actually ours". The trader has asked for equity to drive the risk figures -
 * so the number is used - but own funds are carried beside it, because minus three hundred
 * dollars is the true state of this account's own capital and it should not take arithmetic
 * to see it.
 */
const funds = fundsOf(r);
eq('equity includes the facility', funds.equity, 4685.88);
eq('own funds do not, and are negative', funds.ownFunds, -314.12);
eq('which is the balance line itself', funds.ownFunds, r.balance);

// ----------------------------------------------------------- margin, on the trader's terms

const SPECS = {
  'GOLD_FEB27.a': { size: 100 }, 'GOLDG27.r': { size: 100 }, 'SILVER_MAR27.a': { size: 5000 },
};
const AT_100 = { specs: SPECS, leverage: 100 };
const found = spreadsFrom(r);

eq('the real report still pairs after a full parse', found.settled.length, 9);

/*
 * Worked by hand, from the report's own entry prices:
 *   gold   0.2 lots x 100 oz x 3,691.74 =  73,834.80  / 100 = 738.348
 *   silver 0.2 lots x 5,000 oz x 43.647 =  43,647.00  / 100 = 436.470
 *                                                            1,174.818 -> 1,174.82
 */
const dec21 = found.settled.find((s) => s.openedAt === Date.UTC(2026, 11, 21, 3, 10, 42) / 1000);
eq('the gold leg\u2019s notional', legMargin(dec21.legs[0], AT_100).notional, 73834.80);
eq('the silver leg\u2019s notional', legMargin(dec21.legs[1], AT_100).notional, 43647.00);
eq('and the spread holds both, with no offset', spreadMargin(dec21, AT_100).margin, 1174.82);

eq('at the report\u2019s own 1:500 it would be a fifth of that',
   spreadMargin(dec21, { specs: SPECS, leverage: 500 }).margin, 234.96);

/*
 * THE COLUMN HAS TO ADD UP.
 *
 * The 14 Dec spread's legs are 370.996 and 213.355, which display as 371.00 and 213.36.
 * Rounding each leg and then adding gives 584.36; adding first and rounding after gives
 * 584.35. Both are defensible arithmetic and only one of them matches the two numbers
 * printed above it on the screen - and a trader who finds a total a cent off its own rows
 * is right to re-check every other figure by hand.
 */
const dec14 = found.settled.find((s) => s.openedAt === Date.UTC(2026, 11, 14, 16, 40, 23) / 1000);
const dec14m = spreadMargin(dec14, AT_100);
eq('the legs round as they are shown', dec14m.legs.map((l) => l.margin), [371.00, 213.36]);
eq('and the spread is their sum, to the cent', dec14m.margin, 584.36);
eq('which is what the legs on screen add to',
   Math.round(dec14m.legs.reduce((t, l) => t + l.margin, 0) * 100) / 100, dec14m.margin);

/*
 * The same, for every spread in the report: no total may disagree with its own legs.
 */
eq('no spread\u2019s margin disagrees with its legs',
   found.settled.filter((s) => {
     const m = spreadMargin(s, AT_100);
     return m.margin !== Math.round(m.legs.reduce((t, l) => t + l.margin, 0) * 100) / 100;
   }).length, 0);

/*
 * An unknown instrument is not a margin of zero.
 *
 * Zero is a number a person reads and believes. A spread whose contract size nobody has set
 * must say so, and must not contribute a confident nothing to a total.
 */
const unknown = spreadMargin(dec21, { specs: { 'GOLDG27.r': { size: 100 } }, leverage: 100 });
eq('a missing contract size gives no margin at all', unknown.margin, null);
eq('and says which part is missing', unknown.missing, ['no contract size']);
eq('no leverage and no fixed margin, no figure',
   spreadMargin(dec21, { specs: SPECS, leverage: null }).margin, null);
eq('and a leverage of zero is not division by zero',
   spreadMargin(dec21, { specs: SPECS, leverage: 0 }).margin, null);

eq('every instrument in the report is listed for the settings screen',
   instrumentsIn(found, SPECS, 100).map((i) => i.symbol),
   ['GOLDG27.r', 'GOLD_FEB27.a', 'SILVER_MAR27.a']);
eq('and one with no size set is flagged',
   instrumentsIn(found, { 'GOLDG27.r': { size: 100 } }, 100).filter((i) => i.units === null).map((i) => i.symbol),
   ['GOLD_FEB27.a', 'SILVER_MAR27.a']);

/*
 * MARGIN OR LEVERAGE, and which wins.
 *
 * Leverage says "hold a fraction of what it is worth" and follows the price. A margin per
 * lot is a figure the broker has FIXED and will hold whatever the market does. Where a
 * trader has been told one, that is a fact and the fraction is an estimate, so the fact
 * wins - the same order scenario.js already uses, because two places in one product
 * disagreeing about what a position ties up is worse than either answer.
 */
const dec21Gold = dec21.legs[0];      // 0.2 lots of gold at 3,691.74, 100 oz a lot
eq('by default the account leverage applies',
   legMargin(dec21Gold, AT_100), { notional: 73834.80, margin: 738.35, why: null, basis: 'leverage' });
eq('an instrument\u2019s own leverage overrides the account\u2019s',
   legMargin(dec21Gold, { specs: { 'GOLDG27.r': { size: 100, lev: 200 } }, leverage: 100 }).margin, 369.17);
eq('and a fixed margin per lot overrides both',
   legMargin(dec21Gold, { specs: { 'GOLDG27.r': { size: 100, margin: 1500, lev: 200 } }, leverage: 100 }).margin, 300);
eq('which is lots x the margin, and does not follow the price',
   legMargin({ ...dec21Gold, openPrice: 9999 }, { specs: { 'GOLDG27.r': { size: 100, margin: 1500 } }, leverage: 100 }).margin, 300);
eq('a fixed margin says so',
   legMargin(dec21Gold, { specs: { 'GOLDG27.r': { size: 100, margin: 1500 } } }).basis, 'margin');
eq('with a fixed margin, no leverage is needed at all',
   legMargin(dec21Gold, { specs: { 'GOLDG27.r': { size: 100, margin: 1500 } }, leverage: null }).margin, 300);
eq('a zero margin is not a margin, so leverage still applies',
   legMargin(dec21Gold, { specs: { 'GOLDG27.r': { size: 100, margin: 0 } }, leverage: 100 }).basis, 'leverage');

eq('the settings screen reports what each instrument is set from',
   instrumentsIn(found, { 'GOLDG27.r': { size: 100, margin: 1500 }, 'GOLD_FEB27.a': { size: 100, lev: 200 }, 'SILVER_MAR27.a': { size: 5000 } }, 100)
     .map((i) => `${i.symbol}:${i.basis}`),
   ['GOLDG27.r:margin', 'GOLD_FEB27.a:leverage', 'SILVER_MAR27.a:account']);
eq('and which are not ready at all',
   instrumentsIn(found, { 'GOLDG27.r': { size: 100 } }, null).filter((i) => !i.ready).map((i) => i.symbol),
   ['GOLDG27.r', 'GOLD_FEB27.a', 'SILVER_MAR27.a']);

/*
 * PEAK MARGIN IS A SWEEP, NOT A MAXIMUM.
 *
 * Two spreads held at the same time tie up both margins. Reporting the larger of them would
 * understate the account by half on the day it mattered. In this report nothing overlaps -
 * each spread closes before the next opens - so the peak IS the largest single spread, and
 * the synthetic case below proves the sweep rather than relying on that coincidence.
 */
const peak = peakMargin(found.settled, AT_100);
eq('the peak in the real report is the 21 Dec spread', peak.peak, 1174.82);
eq('and nothing in it overlapped', peak.at, Date.UTC(2026, 11, 21, 3, 10, 42) / 1000);

const overlapping = [
  { openedAt: 100, closedAt: 400, legs: [{ symbol: 'G', volume: 1, openPrice: 100 }] },
  { openedAt: 200, closedAt: 300, legs: [{ symbol: 'G', volume: 1, openPrice: 100 }] },
];
eq('two spreads held together tie up both',
   peakMargin(overlapping, { specs: { G: { size: 1 } }, leverage: 1 }).peak, 200);
const backToBack = [
  { openedAt: 100, closedAt: 200, legs: [{ symbol: 'G', volume: 1, openPrice: 100 }] },
  { openedAt: 200, closedAt: 300, legs: [{ symbol: 'G', volume: 1, openPrice: 100 }] },
];
eq('one closing as the next opens does not double-count',
   peakMargin(backToBack, { specs: { G: { size: 1 } }, leverage: 1 }).peak, 100);

// ------------------------------------------- the same report, as DISPLAYED text

/*
 * THE SPACE IN "3 667.09".
 *
 * Nexus already reads spreadsheets with `raw: false`, which hands over the text as the
 * sheet displays it rather than the underlying numbers - so an MT5 price arrives as the
 * string "3 667.09", thousands separated by a space, and a volume as "0.1". Number() on
 * that is NaN, and a NaN price is a notional of NaN is a margin of NaN: every risk figure
 * on the screen quietly stops being a number.
 *
 * This is the same report through that path. Every figure below is the one the numeric
 * fixture produced, so the two readings have to agree exactly or one of them is wrong.
 */
const asText = JSON.parse(readFileSync(new URL('./fixtures/mt5-report-sheet-text.json', import.meta.url), 'utf8'));
const t = parseMt5Report(asText);

eq('the displayed-text reading is recognised too', isMt5Report(asText), true);
eq('with the same account', t.account, '900001');
eq('the same leverage', t.leverage, 500);
eq('the same eighteen positions', t.positions.length, 18);
eq('a space-separated price is a number, not NaN', t.positions.find((p) => p.id === '1919518').openPrice, 3667.09);
eq('every price read as a number', t.positions.filter((p) => !Number.isFinite(p.openPrice)).length, 0);
eq('and every profit too', t.positions.filter((p) => !Number.isFinite(p.profit)).length, 0);
eq('the balance block survives the text path', [t.balance, t.credit, t.equity], [-314.12, 5000, 4685.88]);
eq('and the total is still the report\u2019s own',
   Math.round(t.positions.reduce((s, p) => s + p.profit + p.commission + p.swap, 0) * 100) / 100, -129.90);

const tFound = spreadsFrom(t);
eq('it pairs into the same nine spreads', tFound.settled.length, 9);
eq('netting the same', Math.round(tFound.settled.reduce((s, x) => s + x.net, 0) * 100) / 100, -129.90);
eq('and holding the same peak margin', peakMargin(tFound.settled, AT_100).peak, 1174.82);

// ------------------------------------------------------------------------ nothing at all

eq('an empty sheet parses to an empty report', parseMt5Report([]).positions, []);
eq('and has no account', parseMt5Report([]).account, '');
eq('peak margin of nothing is nothing', peakMargin([], AT_100).peak, 0);

console.log(fail ? `\n${fail} FAILED (${pass} passed)` : `\nall ${pass} passed`);
process.exit(fail ? 1 : 0);
