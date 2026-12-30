import { kindOf, mt5LoginOf, accountSources, needsAccountNumbers, KINDS, labelOfKind } from '../src/lib/accountKinds.js';

/*
 * What kind of account this is, and therefore what you can feed it.
 *
 * A desk runs Orient through TT, several MT5 logins and an OKX wallet at once, and each
 * takes a completely different thing. The Statements tab used to have one Orient uploader
 * and one MT5 uploader and no idea which account anything belonged to.
 */
let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want));
  } else { pass++; console.log('ok  ', name); }
};

eq('every kind has a label and a source', KINDS.every((k) => k.key && k.label && k.source), true);
eq('an unknown kind reads as manual', labelOfKind('wat'), 'Manual');

// ---------------------------------------------------------------- what kind is it

eq('a kind the trader set wins', kindOf({ id: 'orient', kind: 'mt5' }), 'mt5');
eq('an MT5 login is MT5', kindOf({ id: 'mt5:100030' }), 'mt5');
eq('and so is the bare one', kindOf({ id: 'mt5' }), 'mt5');
eq('orient is Orient', kindOf({ id: 'orient' }), 'orient');
eq('okx is OKX', kindOf({ id: 'okx' }), 'okx');
eq('anything else is manual', kindOf({ id: 'b1abc' }), 'manual');
eq('and so is nothing at all', kindOf({}), 'manual');
eq('a kind that is not a kind falls back to the id', kindOf({ id: 'mt5:7', kind: 'nonsense' }), 'mt5');

/*
 * INFERENCE NEVER READS THE NAME.
 *
 * One desk had an account whose id was `orient` and whose NAME was "MT5 - 100156", because
 * the trader renamed it to work around not being able to add a second MT5 account. Trusting
 * the name would have put MT5 trades through the Orient statement reader - which expects
 * password-protected zips of CSVs and would have found an XLSX.
 */
eq('a misleading name does not change the kind',
   kindOf({ id: 'orient', name: 'MT5 - 100156' }), 'orient');
eq('nor the other way round', kindOf({ id: 'mt5:100030', name: 'Orient main' }), 'mt5');

eq('the login comes out of the id', mt5LoginOf({ id: 'mt5:100030' }), '100030');
eq('a bare mt5 id has no login', mt5LoginOf({ id: 'mt5' }), null);
eq('and nor does anything else', mt5LoginOf({ id: 'orient' }), null);

// ------------------------------------------------------- what is loaded against each

const brokers = [
  { id: 'orient', name: 'Orient', account: '1003050011' },
  { id: 'mt5:100030', name: 'MT5 · 100030' },
  { id: 'mt5:100156', name: 'MT5 · 100156' },
  { id: 'okx', name: 'OKX' },
  { id: 'b1x', name: 'Scratch' },
];
const sources = accountSources({
  brokers,
  statements: [{ account: '1003050011-GHF' }, { account: '1003050011-GHF' }, { account: '9999' }],
  mt5Reports: [{ account: '100030' }, { account: '100031' }, { account: '100156' }],
  okxReadings: 24,
  fills: [{ broker: 'mt5:100030' }, { broker: 'mt5:100030' }, { broker: 'orient' }, { broker: 'b1x' }],
});

eq('each account is named with its kind',
   sources.map((s) => `${s.name}:${s.kind}`),
   ['Orient:orient', 'MT5 · 100030:mt5', 'MT5 · 100156:mt5', 'OKX:okx', 'Scratch:manual']);

/*
 * AN MT5 ACCOUNT COUNTS ITS OWN REPORTS, NOT EVERY REPORT.
 *
 * Three logins uploaded and an account showing "3 reports" would tell a trader their
 * statements are in when the one for THIS account is the one missing.
 */
eq('an MT5 account counts only its own login\u2019s reports',
   sources.filter((s) => s.kind === 'mt5').map((s) => s.loaded), [1, 1]);

/*
 * A LEGACY `mt5` ACCOUNT MUST NOT CLAIM EVERY REPORT.
 *
 * It has no login in its id, from before each login had its own account. Matching everything
 * showed "2 reports" against an empty legacy account while the two real logins beside it,
 * holding eight fills each, both read "none" - so the one account with nothing in it looked
 * like the only one that had been fed.
 */
const legacy = accountSources({
  brokers: [{ id: 'mt5', name: 'MT5' }, { id: 'mt5:100030', name: 'A' }],
  mt5Reports: [{ account: '100030' }, { account: '100031' }],
  fills: [{ broker: 'mt5:100030' }],
});
eq('the login-less account claims nothing', legacy[0].loaded, 0);
eq('and the real login claims its own', legacy[1].loaded, 1);

/*
 * The screen keeps a report WRAPPED as { checksum, fileName, sheet, report }. Reading the
 * wrapper's own `account`, which does not exist, matched nothing and every account read
 * "none" - with the data plainly loaded.
 */
eq('a wrapped report is matched by the account inside it',
   accountSources({ brokers: [{ id: 'mt5:100030' }], mt5Reports: [{ report: { account: '100030' } }] })[0].loaded, 1);
eq('and a bare one still works',
   accountSources({ brokers: [{ id: 'mt5:100030' }], mt5Reports: [{ account: '100030' }] })[0].loaded, 1);

/*
 * Orient numbers its sub-accounts by extending the main number, so a statement belongs to an
 * account when its number starts with the one set against it. The 9999 statement is some
 * other account's and must not be counted here.
 */
eq('an Orient account counts the statements whose number is its own', sources[0].loaded, 2);
eq('OKX counts readings', sources[3].loaded, 24);
eq('and a manual account counts its fills', sources[4].loaded, 1);
eq('the unit is the right word, singular and plural',
   [sources[0].unit, sources[1].unit, sources[3].unit], ['statements', 'report', 'readings']);

/*
 * The account to ring about is one with TRADES and no statements. One with neither is simply
 * new, and saying "nothing loaded" about it would be noise on every fresh desk.
 */
eq('an account with trades and no statements is flagged',
   accountSources({ brokers: [{ id: 'mt5:1' }], fills: [{ broker: 'mt5:1' }] })[0].needsStatements, true);
eq('a brand new account is not', accountSources({ brokers: [{ id: 'mt5:1' }] })[0].needsStatements, false);
eq('nor is a manual one, which has no statements by definition',
   accountSources({ brokers: [{ id: 'b1' }], fills: [{ broker: 'b1' }] })[0].needsStatements, false);

/*
 * TWO ORIENT ACCOUNTS AND NO NUMBERS SET cannot be told apart: every statement would count
 * towards both, and both would show the same figures. One Orient account with no number is
 * fine - there is nothing to confuse it with - so the screen only asks when it must.
 */
const twoOrient = accountSources({
  brokers: [{ id: 'orient', name: 'A' }, { id: 'orient:2', name: 'B' }],
  statements: [{ account: '1001' }, { account: '2002' }],
});
eq('with no numbers set, both Orient accounts claim every statement',
   twoOrient.map((s) => s.loaded), [2, 2]);
eq('which the screen is told to ask about', needsAccountNumbers(twoOrient), true);
eq('one Orient account alone is never ambiguous',
   needsAccountNumbers(accountSources({ brokers: [{ id: 'orient' }], statements: [{ account: '1' }] })), false);
eq('and numbers set resolve it',
   needsAccountNumbers(accountSources({
     brokers: [{ id: 'orient', account: '1001' }, { id: 'orient:2', account: '2002' }],
     statements: [{ account: '1001' }, { account: '2002' }],
   })), false);

eq('no accounts is an empty list, not an error', accountSources({}), []);

console.log(fail ? `\n${fail} FAILED (${pass} passed)` : `\nall ${pass} passed`);
process.exit(fail ? 1 : 0);
