import { summaryRows, inRange, endOfDay, monthsIn } from '../src/lib/cumulative.js';

/*
 * The cumulative table: every broker, what it was given, what it did with it.
 *
 * The shape is the trader's own: Broker, Capital Deployed, P&L, Return on capital %, and a
 * total. The figures below are his sample month, worked through this code - so if the
 * arithmetic ever stops matching the table he drew, this is what says so.
 */

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want));
  } else { pass++; console.log('ok  ', name); }
};

// ------------------------------------------------------------------- the range

eq('a day inside the range is in', inRange('2026-12-15T10:00:00Z', '2026-12-01', '2026-12-31'), true);
eq('the first day is in', inRange('2026-12-01T00:00:00Z', '2026-12-01', '2026-12-31'), true);

/*
 * THE LAST DAY IS THE WHOLE LAST DAY.
 *
 * A trader who picks 1-31 December means December. A range that stops at midnight on the
 * 31st silently drops that day's trading - the busiest day of the month, on the screen that
 * exists to total the month, with nothing on screen to say anything is missing.
 */
eq('the last day is in, right to the end of it',
   inRange('2026-12-31T23:59:00Z', '2026-12-01', '2026-12-31'), true);
eq('and the next day is not', inRange('2027-01-01T00:00:01Z', '2026-12-01', '2026-12-31'), false);
eq('nor the day before the first', inRange('2026-11-30T23:59:59Z', '2026-12-01', '2026-12-31'), false);
eq('an open range takes everything', inRange('1999-01-01T00:00:00Z', null, null), true);
eq('an unreadable timestamp is out, not in', inRange('not a date', '2026-12-01', '2026-12-31'), false);
eq('the end of a day is its last millisecond', endOfDay('2026-12-31'), Date.parse('2026-12-31T23:59:59.999Z'));

// ------------------------------------------------- the trader's own sample month

/*
 * His table, rebuilt from a ledger:
 *
 *   MT-5   50,000.00   -1,735.00   -3.47%
 *   TT     45,000.00   11,409.00   25.35%
 *   OKX     9,000.00     -391.31   -4.35%
 *   Total 104,000.00    9,282.69    8.93%
 *
 * Every figure here is his, not one this code chose. The point of the test is that the
 * arithmetic agrees with the table he already reads by hand.
 */
const accounts = [
  { id: 'mt5', name: 'MT-5', capital: 50000, currency: 'USD' },
  { id: 'orient', name: 'TT', capital: 45000, currency: 'USD' },
  { id: 'okx', name: 'OKX', capital: 9000, currency: 'USD' },
];
const D = (d) => `2026-12-${String(d).padStart(2, '0')}T12:00:00Z`;
const realized = [
  { ts: D(5), broker: 'mt5', pnl: -1735 },
  { ts: D(9), broker: 'orient', pnl: 11409 },
  { ts: D(31), broker: 'okx', pnl: -391.31 },
];

const dec = summaryRows({ accounts, realized, from: '2026-12-01', to: '2026-12-31' });

eq('the rows are his rows', dec.rows.map((r) => [r.name, r.capital, r.net, r.returnPct]), [
  ['MT-5', 50000, -1735, -3.47],
  ['TT', 45000, 11409, 25.35],
  ['OKX', 9000, -391.31, -4.35],
]);
eq('capital deployed totals', dec.total.capital, 104000);
eq('P&L totals', dec.total.net, 9282.69);
eq('and the return on the whole desk', dec.total.returnPct, 8.93);

/*
 * The OKX trade is on the 31st. If the range stopped at midnight it would vanish, the total
 * would read 9,674.00 and the return 9.3% - a better month than happened, with nothing to
 * show it was wrong.
 */
eq('the trade on the last day is counted', dec.rows[2].trades, 1);

// --------------------------------------------------------- realised, fees, net

/*
 * Fees live INSIDE the realised ledger as negative entries - the book's own convention. So
 * net is the straight sum and gross is net minus fees, never net plus a separately-counted
 * fee total: that would charge the desk twice, and it would look like a bad month rather
 * than like a bug.
 */
const withFees = summaryRows({
  accounts: [{ id: 'orient', name: 'TT', capital: 45000, currency: 'USD' }],
  realized: [
    { ts: D(9), broker: 'orient', pnl: 12000 },
    { ts: D(9), broker: 'orient', pnl: -591, fee: true },
  ],
  from: '2026-12-01', to: '2026-12-31',
});
eq('gross is before fees', withFees.rows[0].gross, 12000);
eq('fees are their own column, and negative', withFees.rows[0].fees, -591);
eq('net is what reached the account', withFees.rows[0].net, 11409);
eq('gross plus fees is net, so the row adds up',
   Math.round((withFees.rows[0].gross + withFees.rows[0].fees) * 100) / 100, withFees.rows[0].net);
eq('and a fee is not counted as a trade', withFees.rows[0].trades, 1);

/*
 * Statement charges - market data, platform - are not in the fill ledger. They are stated
 * POSITIVE as a cost, so they come off, and they land in the fees column with the rest.
 */
const withCharges = summaryRows({
  accounts: [{ id: 'orient', name: 'TT', capital: 45000, currency: 'USD' }],
  realized: [{ ts: D(9), broker: 'orient', pnl: 12000 }],
  charges: [{ ts: D(20), broker: 'orient', amount: 591 }],
  from: '2026-12-01', to: '2026-12-31',
});
eq('a platform charge comes off the net', withCharges.rows[0].net, 11409);
eq('and shows in fees', withCharges.rows[0].fees, -591);
eq('gross is untouched by it', withCharges.rows[0].gross, 12000);
eq('a charge outside the range does not count',
   summaryRows({ accounts: [{ id: 'orient', name: 'TT', capital: 45000, currency: 'USD' }],
     realized: [{ ts: D(9), broker: 'orient', pnl: 12000 }],
     charges: [{ ts: '2027-01-04T12:00:00Z', broker: 'orient', amount: 591 }],
     from: '2026-12-01', to: '2026-12-31' }).rows[0].net, 12000);

// ---------------------------------------------------------------- open P&L

const withOpen = summaryRows({
  accounts, realized, openPnl: { mt5: 400, orient: -120, okx: 0 },
  from: '2026-12-01', to: '2026-12-31',
});
eq('open P&L is its own column', withOpen.rows.map((r) => r.open), [400, -120, 0]);
eq('and does NOT move the realised figure', withOpen.rows.map((r) => r.net), [-1735, 11409, -391.31]);
/*
 * The return is on what was realised, because that is what the capital actually earned.
 * Folding an open position's mark into it would make the month's return move with the
 * market after the month had ended.
 */
eq('nor the return', withOpen.rows[0].returnPct, -3.47);
eq('the open total is separate too', withOpen.total.open, 280);

// ------------------------------------------------------------------ the edges

eq('an account with no capital has no return, rather than infinity',
   summaryRows({ accounts: [{ id: 'x', name: 'X', capital: 0, currency: 'USD' }],
     realized: [{ ts: D(1), broker: 'x', pnl: 100 }], from: '2026-12-01', to: '2026-12-31' }).rows[0].returnPct,
   null);
eq('an account that did nothing reads zero, not blank',
   summaryRows({ accounts, realized: [], from: '2026-12-01', to: '2026-12-31' }).rows.map((r) => r.net), [0, 0, 0]);
eq('a ledger entry for an unknown broker is simply not counted',
   summaryRows({ accounts, realized: [{ ts: D(1), broker: 'nowhere', pnl: 9999 }], from: '2026-12-01', to: '2026-12-31' }).total.net, 0);
eq('an entry with no broker falls to "default", not to the first account',
   summaryRows({ accounts: [{ id: 'default', name: 'Main', capital: 1000, currency: 'USD' }],
     realized: [{ ts: D(1), pnl: 50 }], from: '2026-12-01', to: '2026-12-31' }).rows[0].net, 50);

/*
 * MIXED CURRENCIES GET NO TOTAL.
 *
 * Adding rupees to dollars gives a number that looks authoritative and means nothing, and
 * somebody could size a position on it. The rows still stand on their own; only the sum is
 * withheld, and it says why.
 */
const mixed = summaryRows({
  accounts: [
    { id: 'a', name: 'A', capital: 1000, currency: 'USD' },
    { id: 'b', name: 'B', capital: 80000, currency: 'INR' },
  ],
  realized: [{ ts: D(1), broker: 'a', pnl: 100 }, { ts: D(1), broker: 'b', pnl: 5000 }],
  from: '2026-12-01', to: '2026-12-31',
});
eq('a mixed-currency desk gets no total', mixed.total.mixed, true);
eq('and no figure that could be read as one', [mixed.total.net, mixed.total.capital, mixed.total.returnPct], [null, null, null]);
eq('but it names the currencies, so the reason is on screen', mixed.total.currencies, ['USD', 'INR']);
eq('the rows themselves still stand', mixed.rows.map((r) => r.net), [100, 5000]);

// ------------------------------------------------------------- month shortcuts

const months = monthsIn([{ ts: D(1) }, { ts: '2026-11-15T00:00:00Z' }, { ts: D(20) }]);
eq('months are listed newest first', months.map((m) => m.key), ['2026-12', '2026-11']);
eq('with a label a person reads', months[0].label, 'Dec 26');
eq('and a range that covers the whole month', [months[0].from, months[0].to], ['2026-12-01', '2026-12-31']);
eq('February gets 28 days in a common year', monthsIn([{ ts: '2027-02-10T00:00:00Z' }])[0].to, '2027-02-28');
eq('and 29 in a leap year', monthsIn([{ ts: '2028-02-10T00:00:00Z' }])[0].to, '2028-02-29');
eq('an unreadable timestamp makes no month', monthsIn([{ ts: 'wat' }]), []);

eq('nothing at all is an empty table, not an error', summaryRows({}).rows, []);

console.log(fail ? `\n${fail} FAILED (${pass} passed)` : `\nall ${pass} passed`);
process.exit(fail ? 1 : 0);
