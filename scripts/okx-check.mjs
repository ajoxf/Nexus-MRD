import { num, prehash, balancePath, okxTimestamp, okxTime, readBalance, unutilizedMargin, tneOverIm, toSnapshotRow, okxMessage, OkxError, OKX_DEFAULT_HOST, BALANCE_PATH } from '../src/lib/okx.js';
let fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want)); }
  else console.log('ok  ', name);
};
const throws = (name, fn, test) => {
  try { fn(); fail++; console.log('FAIL', name, '\n  it did not throw'); }
  catch (e) { const ok = test(e); if (!ok) { fail++; console.log('FAIL', name, '\n  threw', e.message); } else console.log('ok  ', name); }
};

/* ---------------------------------------------------------------------------
 * THE DANGEROUS ONE
 *
 * OKX returns every figure as a string and returns "" for a field that does not
 * apply. Its own sample reply carries mgnRatio: "" and ordFroz: "" alongside
 * imr: "0". Read "" as zero and an account with NO margin figure reports zero
 * initial margin — which renders as 100% unutilized margin, in green, on a risk
 * screen. A missing figure has to stay missing all the way to the page.
 * ------------------------------------------------------------------------- */
eq('an empty string is missing, not zero', num(''), null);
eq('…and so is a blank one', num('   '), null);
eq('…and null, and undefined', [num(null), num(undefined)], [null, null]);
eq('but "0" is a real zero', num('0'), 0);
eq('…and so is "0.00"', num('0.00'), 0);
eq('a figure comes back as a number', num('8976.62220923'), 8976.62220923);
eq('a negative one too', num('-310.5'), -310.5);
eq('nonsense is missing, not NaN', num('n/a'), null);

/* ---------------------------------------------------------------------------
 * The request
 * ------------------------------------------------------------------------- */
eq('the API host is not the website', OKX_DEFAULT_HOST, 'https://openapi.okx.com');
eq('the balance path', BALANCE_PATH, '/api/v5/account/balance');
eq('a timestamp is ISO 8601 UTC to the millisecond',
  okxTimestamp(new Date('2020-12-08T09:08:57.715Z')), '2020-12-08T09:08:57.715Z');
eq('…milliseconds are present even when they are zero',
  /\.\d{3}Z$/.test(okxTimestamp(new Date('2026-12-30T00:05:00.000Z'))), true);

/*
 * The signed string is timestamp + METHOD + requestPath + body, and for a GET the
 * query string is part of the PATH, not a body. Signing the bare path while
 * requesting one with a query fails with a signature error that looks exactly
 * like a wrong secret key — hours lost checking the wrong thing.
 */
eq('the string to sign', prehash({ timestamp: '2020-12-08T09:08:57.715Z', method: 'GET', path: '/api/v5/account/balance' }),
  '2020-12-08T09:08:57.715ZGET/api/v5/account/balance');
eq('the method is upper case', prehash({ timestamp: 'T', method: 'get', path: '/p' }), 'TGET/p');
eq('a query string is signed as part of the path',
  prehash({ timestamp: 'T', path: '/api/v5/account/balance?ccy=BTC' }), 'TGET/api/v5/account/balance?ccy=BTC');
eq('no currency filter, no query string', balancePath(), '/api/v5/account/balance');
eq('one currency', balancePath('btc'), '/api/v5/account/balance?ccy=BTC');
eq('several, as OKX takes them', balancePath(['BTC', 'usdt']), '/api/v5/account/balance?ccy=BTC,USDT');

/* ---------------------------------------------------------------------------
 * The reply. OKX answers HTTP 200 with the error inside the body, so the body is
 * the only thing worth believing.
 * ------------------------------------------------------------------------- */
const ok = (over = {}) => JSON.stringify({
  code: '0', msg: '',
  data: [{
    totalEq: '9977.0641141', adjEq: '9850.21', imr: '2231.00', mmr: '1115.50',
    mgnRatio: '8.83', ordFroz: '0', availEq: '7619.21', isoEq: '0', upl: '-12.40',
    notionalUsd: '22310.00', uTime: '1798675500000', details: [], ...over,
  }],
});

{
  const s = readBalance(ok());
  eq('the figures are read as numbers', [s.totalEq, s.adjEq, s.imr, s.mmr], [9977.0641141, 9850.21, 2231, 1115.5]);
  eq('OKX\'s own margin ratio is kept as stated', s.mgnRatio, 8.83);
  eq('the account-level frozen margin is ordFroz, not ordFrozen', s.ordFroz, 0);
  eq('uTime becomes a real timestamp', s.uTime, new Date(1798675500000).toISOString());
}
{
  // Exactly OKX's own sample shape: blanks beside a real zero.
  const s = readBalance(ok({ mgnRatio: '', ordFroz: '', imr: '0', mmr: '0' }));
  eq('a blank margin ratio stays missing', s.mgnRatio, null);
  eq('a blank frozen margin stays missing', s.ordFroz, null);
  eq('…while a stated zero stays zero', [s.imr, s.mmr], [0, 0]);
}
throws('an error code is an error even on HTTP 200', () => readBalance('{"code":"50113","msg":"Invalid Sign","data":[]}'),
  (e) => e instanceof OkxError && e.code === '50113' && /signature/i.test(e.message));
throws('success with no account is not success', () => readBalance('{"code":"0","msg":"","data":[]}'),
  (e) => /no account/i.test(e.message));
throws('a reply that is not JSON', () => readBalance('<html>maintenance</html>'), (e) => /isn't a reply/.test(e.message));
throws('an empty reply', () => readBalance(''), (e) => e instanceof OkxError);
// The code is the STRING "0". A numeric 0 would be a different reply, and treating
// "no message" as success would accept an error that forgot to explain itself.
throws('a missing code is not success', () => readBalance('{"msg":"","data":[{}]}'), (e) => e instanceof OkxError);
eq('the clock-skew error says what to look at', /30 seconds/.test(okxMessage('50102', '')), true);
eq('an unknown code is passed through with its number', okxMessage('12345', 'Something'), 'OKX refused the request: Something (code 12345)');

/* ---------------------------------------------------------------------------
 * Unutilized margin
 * ------------------------------------------------------------------------- */
eq('the share of equity not already committed',
  unutilizedMargin({ adjEq: 86204.11, imr: 22310 }), { amount: 63894.11, pct: 0.741196 });
eq('nothing open is all of it free', unutilizedMargin({ adjEq: 1000, imr: 0 }), { amount: 1000, pct: 1 });
/*
 * imr 0 and imr null must not render alike: one says nothing is committed, the
 * other says OKX did not tell us. A screen that shows 100% for both is wrong in
 * the reassuring direction.
 */
eq('no margin figure is no answer, not 100%', unutilizedMargin({ adjEq: 1000, imr: null }), null);
eq('no equity figure is no answer either', unutilizedMargin({ adjEq: null, imr: 10 }), null);
eq('an empty account does not divide by zero', unutilizedMargin({ adjEq: 0, imr: 0 }), null);
eq('nothing at all', [unutilizedMargin(null), unutilizedMargin({})], [null, null]);
eq('margin beyond equity is reported, not clamped',
  unutilizedMargin({ adjEq: 1000, imr: 1200 }), { amount: -200, pct: -0.2 });

eq('TNE / IM, the ratio the rest of the platform speaks in', tneOverIm({ adjEq: 86204.11, imr: 22310 }), 3.8639);
eq('…and it is not a number on an empty book', tneOverIm({ adjEq: 1000, imr: 0 }), null);
eq('…nor when OKX said nothing', tneOverIm({ adjEq: 1000, imr: null }), null);

/* ---------------------------------------------------------------------------
 * The row that gets stored
 * ------------------------------------------------------------------------- */
{
  const s = readBalance(ok({ mgnRatio: '' }));
  const row = toSnapshotRow(s, { userId: 'u-1', takenAt: new Date('2026-12-30T00:05:00Z') });
  eq('it maps onto the table\'s columns',
    Object.keys(row).sort(),
    ['adj_eq', 'imr', 'mgn_ratio', 'mmr', 'ord_froz', 'raw', 'source', 'taken_at', 'total_eq', 'u_time', 'user_id']);
  eq('the blank is stored as null, so the database agrees with the reader', row.mgn_ratio, null);
  eq('the source is recorded on every row', row.source, 'api');
  eq('…and an estimate says so', toSnapshotRow(s, { userId: 'u-1', source: 'estimated' }).source, 'estimated');
  eq('u_time identifies the STATE, so a retry writes nothing new', row.u_time, new Date(1798675500000).toISOString());
  eq('what OKX actually said is kept', typeof row.raw, 'object');
}

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
