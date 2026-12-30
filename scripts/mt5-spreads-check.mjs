import { readFileSync } from 'node:fs';
import {
  classifyComment, mt5Time, spreadsFrom, spreadsAcross, summarise, describe, HEDGE_WINDOW_SEC,
} from '../src/lib/mt5Spreads.js';
import { parseMt5Report } from '../src/lib/mt5Report.js';

/*
 * Which MT5 trades were spreads, proved against a real report.
 *
 * The fixture is a real December of a real desk, anonymised - holder, account number,
 * broker and server replaced - with every FIGURE left exactly as the report wrote it. Its total is -$129.90, and
 * that number is the spine of this file: whatever the pairing decides, the legs it pairs
 * have to add back up to what the broker says the month made.
 *
 * The report happens to contain only market-crossed spreads, which are the easy case. The
 * cases that will actually hurt - a resting limit hedged under a different id, a leg whose
 * partner was refused, a reused id - are built by hand below from the placing algo's own
 * rules, because a parser tested only on the day everything worked is not tested.
 */
const real = JSON.parse(readFileSync(new URL('./fixtures/mt5-ladder-report.json', import.meta.url), 'utf8'));

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want));
  } else { pass++; console.log('ok  ', name); }
};

// ---------------------------------------------------------------- the comment vocabulary

eq('an :A leg is a spread leg', classifyComment('LADDER0002-8eb6:A'), { kind: 'spread-leg', key: 'LADDER0002-8EB6', leg: 'A' });
eq('and so is its :B', classifyComment('LADDER0002-8eb6:B'), { kind: 'spread-leg', key: 'LADDER0002-8EB6', leg: 'B' });
eq('a bare LADDER id is a resting quote, not half a pair',
   classifyComment('LADDER0007-1f3c'), { kind: 'quote', key: 'LADDER0007-1F3C', leg: null });
eq('a bare HEDGE id is the leg crossed to cover one',
   classifyComment('HEDGE0009-77aa'), { kind: 'hedge', key: 'HEDGE0009-77AA', leg: null });

/*
 * A HEDGE leg carries :A / :B TOO.
 *
 * The algo sends it through the same path as a market-crossed leg, so the suffix is there —
 * it says which side of the pair this is, not how it got there. What it does not carry is
 * the quoting leg's id. Reading `HEDGE0005-6293:B` as half of a LADDER pair would report a
 * covered position as a naked one, which is the opposite of what happened; this is the
 * assertion that keeps the two apart. (The committed hedge-report fixture contains exactly
 * this comment, so it is not a hypothetical.)
 */
eq('a suffixed HEDGE leg is a hedge, not half a spread',
   classifyComment('HEDGE0005-6293:B'), { kind: 'hedge', key: 'HEDGE0005-6293', leg: 'B' });
eq('and it is never mistaken for a LADDER leg',
   classifyComment('HEDGE0005-6293:B').kind === classifyComment('LADDER0002-8eb6:B').kind, false);
eq('CLOSE opens nothing', classifyComment('CLOSE').kind, 'close');
eq('nor does UNWIND', classifyComment('UNWIND').kind, 'close');
eq('nor CXL, RECONCILE or UNCLAIMED',
   ['CXL', 'RECONCILE', 'UNCLAIMED'].map((c) => classifyComment(c).kind), ['close', 'close', 'close']);
eq('an empty comment is a hand-placed trade, not a parse failure', classifyComment('').kind, 'manual');
eq('and so is anything else', classifyComment('my own trade').kind, 'manual');

/*
 * Case is not decoration here. The algo writes the hex lowercase and the leg letter upper,
 * but MT5 is quoting a string back at us through a report exporter, and a parser that only
 * matches one casing fails silently - as an unpaired leg, which reads like a naked position.
 */
eq('casing does not decide whether a spread is a spread',
   classifyComment('ladder0002-8EB6:a'), { kind: 'spread-leg', key: 'LADDER0002-8EB6', leg: 'A' });

// ------------------------------------------------------------------------------- the clock

eq('MT5 dots are read as a date', mt5Time('2026.12.14 16:40:23'), Date.UTC(2026, 11, 14, 16, 40, 23) / 1000);
eq('seconds may be missing', mt5Time('2026.12.14 16:40'), Date.UTC(2026, 11, 14, 16, 40, 0) / 1000);
/*
 * `new Date('2026.12.14 16:40:23')` is NaN in Node. Returning null rather than NaN is what
 * keeps an unreadable row OUT of every window test instead of landing it in all of them.
 */
eq('an unreadable time is null, never zero and never now', mt5Time('14/12/2026 16:40'), null);
eq('and so is a blank one', mt5Time(''), null);

// --------------------------------------------------------- the real report, start to finish

const found = spreadsFrom(real);
const sum = summarise(found);

eq('every spread in the report paired on its tag', sum.settled, 9);
eq('none needed a judgement call', sum.candidate, 0);
eq('no leg was left without a partner', sum.half, 0);
eq('and nothing was hand-placed', sum.single, 0);

/*
 * THE ONE THAT MATTERS.
 *
 * Nine pairs, eighteen legs, and their sum is the figure at the foot of the broker's own
 * report. If a leg were dropped, double-counted or welded to the wrong partner, this is
 * where it shows - which is why the total is checked against the statement rather than
 * against anything this code worked out.
 */
eq('the paired legs add up to the report total', sum.netSettled, -129.90);
eq('and nothing is outside the pairs', sum.net, -129.90);
eq('eighteen legs, all accounted for', found.settled.reduce((n, s) => n + s.legs.length, 0), 18);

eq('every spread has exactly one A and one B',
   found.settled.filter((s) => s.legs.map((l) => l.leg).sort().join('') !== 'AB').length, 0);
eq('both legs of a spread are opposite sides',
   found.settled.filter((s) => s.legs[0].side === s.legs[1].side).length, 0);
eq('and two different instruments',
   found.settled.filter((s) => s.legs[0].symbol === s.legs[1].symbol).length, 0);

eq('the first spread reads back as the report writes it',
   describe(found.settled[0]),
   'sell 0.1 GOLD_FEB27.a  vs  buy 0.1 SILVER_MAR27.a — paired by LADDER0002-8EB6');
eq('and nets what its two legs made', found.settled[0].net, 57.70);

// The worst day in the report, carried through whole rather than smoothed.
const worst = found.settled.reduce((w, s) => (s.net < w.net ? s : w));
eq('the losing spread is the 18 Dec one', worst.net, -613.40);
eq('whose gold leg made money while the spread lost it',
   worst.legs.map((l) => l.net), [600.60, -1214]);

// -------------------------------------------------------- the cases the report does not have

const at = (s) => `2026.12.14 ${s}`;
const leg = (id, symbol, side, comment, time, profit) => ({
  order: { id, comment },
  position: { id, symbol, side, volume: 0.1, openedAt: time, closedAt: at('18:00:00'), profit, commission: 0, swap: 0 },
});
const report = (...legs) => ({ orders: legs.map((l) => l.order), positions: legs.map((l) => l.position) });

/*
 * A spread that started as a resting limit.
 *
 * The quoting leg rests under a bare LADDER id. When it fills, the algo crosses the other
 * leg under a FRESH HEDGE id - so the statement holds two legs of one spread with no shared
 * identifier anywhere. Nothing in the file pairs them, and this is the case the trader has
 * to confirm with the dealer rather than the one we can assert.
 */
const quoted = spreadsFrom(report(
  leg('2001', 'GOLDG27.r', 'buy', 'LADDER0011-aa01', at('09:00:00'), 300),
  leg('2002', 'SILVER_MAR27.a', 'sell', 'HEDGE0012-bb02:B', at('09:00:01'), -250),
));
eq('a quote and its hedge are NOT reported as settled', quoted.settled.length, 0);
eq('they are offered as one candidate', quoted.candidate.length, 1);
eq('carrying both ids, so the pairing can be audited', quoted.candidate[0].key, 'LADDER0011-AA01+HEDGE0012-BB02');

/*
 * A hedge leg with NOTHING to cover.
 *
 * Its quoting leg is on the other MT5 account, in a report that has not been uploaded. It is
 * reported as a single rather than as half a spread: we know it covered something, we just
 * cannot see what, and calling it a naked leg would raise an alarm about a position that was
 * hedged all along.
 */
const orphanHedge = spreadsFrom(report(
  leg('2003', 'SILVER_MAR27.a', 'sell', 'HEDGE0012-bb02:B', at('09:00:01'), -250),
));
eq('a lone hedge leg is not reported as a naked half', orphanHedge.half.length, 0);
eq('it is a single', orphanHedge.single.length, 1);
eq('and the gap that justified it', quoted.candidate[0].apartSec, 1);
eq('its net is still the two legs', quoted.candidate[0].net, 50);
eq('and it SAYS it is not tagged',
   describe(quoted.candidate[0]).includes('not tagged as a pair'), true);

/*
 * The same two legs, far enough apart that nothing links them.
 *
 * Two hours is not a spread, it is two trades. Pairing them because they happen to be
 * opposite sides of different metals is exactly the invented history this module exists to
 * avoid, so the window is a hard edge rather than a preference.
 */
const apart = spreadsFrom(report(
  leg('2001', 'GOLDG27.r', 'buy', 'LADDER0011-aa01', at('09:00:00'), 300),
  leg('2002', 'SILVER_MAR27.a', 'sell', 'HEDGE0012-bb02:B', at('11:00:00'), -250),
));
eq('legs two hours apart are not paired', apart.candidate.length, 0);
eq('they are reported as two singles', apart.single.length, 2);
eq('the window is the only thing that decided it', HEDGE_WINDOW_SEC, 120);

const sameSide = spreadsFrom(report(
  leg('2001', 'GOLDG27.r', 'buy', 'LADDER0011-aa01', at('09:00:00'), 300),
  leg('2002', 'SILVER_MAR27.a', 'buy', 'HEDGE0012-bb02:B', at('09:00:01'), -250),
));
eq('two buys are not a spread however close together', sameSide.candidate.length, 0);

/*
 * A leg whose partner was refused.
 *
 * The algo sends leg A first, and if leg B is rejected it takes A straight back off under
 * UNWIND. What is left in the statement is a lone :A - a position that was naked, however
 * briefly. Reporting it as a spread would hide that; dropping it would hide it better.
 */
const naked = spreadsFrom(report(
  leg('3001', 'GOLDG27.r', 'buy', 'LADDER0020-cc03:A', at('10:00:00'), -12),
));
eq('a lone tagged leg is not a spread', naked.settled.length, 0);
eq('it is reported as a half', naked.half.length, 1);
eq('saying plainly that its partner is missing',
   describe(naked.half[0]).includes('no partner in this report'), true);
eq('and its loss is not lost', summarise(naked).net, -12);

/*
 * THE REUSED ID.
 *
 * `LADDER{counter}-{4 hex}` restarts its counter with the process, and four hex characters
 * is 65,536 values - the real report already carries four different spreads called
 * LADDER0002. Two spreads sharing a WHOLE id is unlikely, not impossible, and welding them
 * into one four-legged trade would put a number on the screen that no statement agrees with.
 *
 * Legs of one spread are sent milliseconds apart. A reused id is days apart. Time splits it.
 */
const reused = spreadsFrom(report(
  leg('4001', 'GOLDG27.r', 'buy', 'LADDER0002-dd04:A', at('09:00:00'), 100),
  leg('4002', 'SILVER_MAR27.a', 'sell', 'LADDER0002-dd04:B', at('09:00:01'), -40),
  leg('4003', 'GOLDG27.r', 'sell', 'LADDER0002-dd04:A', '2026.12.19 15:00:00', -70),
  leg('4004', 'SILVER_MAR27.a', 'buy', 'LADDER0002-dd04:B', '2026.12.19 15:00:01', 90),
));
eq('one id used twice is two spreads, not one of four legs', reused.settled.length, 2);
eq('each with two legs', reused.settled.map((s) => s.legs.length), [2, 2]);
eq('and each netting its own pair', reused.settled.map((s) => s.net), [60, 20]);
eq('with nothing left over', reused.half.length + reused.single.length, 0);

/*
 * An order that never became a position.
 *
 * A cancelled or rejected pending is in the Orders section with no position behind it. It
 * is evidence about intent, and this is a reading of the book.
 */
const ghost = spreadsFrom({
  orders: [{ id: '5001', comment: 'LADDER0030-ee05:A' }, { id: '5002', comment: 'LADDER0030-ee05:B' }],
  positions: [{ id: '5001', symbol: 'GOLDG27.r', side: 'buy', volume: 0.1, openedAt: at('09:00:00'), profit: 10, commission: 0, swap: 0 }],
});
eq('an order with no position behind it is not a leg', ghost.settled.length, 0);
eq('the one that did deal is a half', ghost.half.length, 1);

/* ------------------------------------------------- two accounts, one spread

 * THE CASE THAT CHANGES WHAT THE SCREEN SAYS.
 *
 * The placing algo is built to run leg A on one MT5 account and leg B on another. The
 * fixture below is that desk - two reports already committed to this repo from the
 * September work, one holding every `:A` and the other every `:B`.
 *
 * Read a file at a time, it is EIGHT legs with no partner: eight naked positions, which is
 * the loudest thing a risk screen can say and is false. Read together it is four spreads
 * with nothing left over. That difference is the whole reason spreadsAcross() exists.
 */
const twoAccounts = JSON.parse(readFileSync(new URL('./fixtures/mt5-hedge-report.json', import.meta.url), 'utf8'));
const pair = Object.values(twoAccounts).map((rows) => parseMt5Report(rows));

eq('the two reports are two different accounts',
   pair.map((r) => r.account), ['100030', '100031']);

const alone = pair.map((r) => spreadsFrom(r));
eq('alone, neither report pairs a single spread', alone.map((f) => f.settled.length), [0, 0]);
eq('and every leg looks like it had no partner', alone.map((f) => f.half.length), [4, 4]);

const together = spreadsAcross(pair);
eq('together, they are four spreads', together.settled.length, 4);
eq('with nothing unpaired', [together.half.length, together.single.length, together.candidate.length], [0, 0, 0]);
eq('each one spanning both accounts', together.settled.filter((s) => s.crossAccount).length, 4);
eq('and both accounts are named', together.accounts, ['100030', '100031']);

eq('each spread is one leg from each account',
   together.settled.filter((s) => s.legs[0].account === s.legs[1].account).length, 0);
eq('long one instrument, short the other',
   together.settled.filter((s) => s.legs[0].side === s.legs[1].side).length, 0);

/*
 * The totals have to survive the pooling.
 *
 * Each report's own closed P&L is -0.04 and +7.78. Pairing must move P&L between spreads,
 * never into or out of the set: if pooling changed the total, it would be inventing or
 * losing a trade.
 */
const apart2 = pair.map((r) => Math.round(r.positions.reduce((t, x) => t + x.profit + x.commission + x.swap, 0) * 100) / 100);
eq('the two reports\u2019 own totals', apart2, [-0.04, 7.78]);
eq('and the paired spreads add to the same', summarise(together).net, Math.round((apart2[0] + apart2[1]) * 100) / 100);

/*
 * Position tickets repeat across accounts, so nothing may be keyed on the bare ticket.
 */
const collide = spreadsAcross([
  { account: 'A', orders: [{ id: '7', comment: 'LADDER0030-ff01:A' }],
    positions: [{ id: '7', symbol: 'WTI', side: 'buy', volume: 1, openedAt: at('09:00:00'), closedAt: at('10:00:00'), profit: 10, commission: 0, swap: 0 }] },
  { account: 'B', orders: [{ id: '7', comment: 'LADDER0030-ff01:B' }],
    positions: [{ id: '7', symbol: 'BRENT', side: 'sell', volume: 1, openedAt: at('09:00:01'), closedAt: at('10:00:00'), profit: -4, commission: 0, swap: 0 }] },
]);
eq('the same ticket number on two accounts is two legs', collide.settled.length, 1);
eq('and both are kept', collide.settled[0].legs.map((l) => l.account), ['A', 'B']);
eq('netting both', collide.settled[0].net, 6);

eq('one report through spreadsAcross is the same as spreadsFrom',
   spreadsAcross([real]).settled.length, spreadsFrom(real).settled.length);

eq('an empty report is empty, not an error', summarise(spreadsFrom({})).net, 0);
eq('and so is one with nothing in it', spreadsFrom({ orders: [], positions: [] }).settled.length, 0);

console.log(fail ? `\n${fail} FAILED (${pass} passed)` : `\nall ${pass} passed`);
process.exit(fail ? 1 : 0);
