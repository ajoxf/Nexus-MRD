import { readFileSync } from 'node:fs';
import {
  normaliseLoginId, looksLikeLoginId, looksLikeEmail, formatLoginId,
  generateTempPassword, generateRecoveryCodes, maskEmail, lockState,
  LOGIN_ID_RE, FIRST_LOGIN_ID, MAX_ATTEMPTS, SIGN_IN_REFUSAL,
} from '../src/lib/logins.js';

/*
 * Signing in with a number the desk issued, rather than an email address.
 *
 * The account's email stays exactly where it is: it is what Stripe is handed as the
 * customer's address, what a receipt is sent to, and what a referral records. A login id is
 * kept beside it instead, which is what makes this reversible on a live desk.
 */
let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want));
  } else { pass++; console.log('ok  ', name); }
};

// ------------------------------------------------------------------ the id itself

eq('six digits is a login id', looksLikeLoginId('100001'), true);
eq('spaces and dashes are not a wrong id', normaliseLoginId(' 100 001 '), '100001');
eq('and such an id still reads', looksLikeLoginId('100-001'), true);
eq('five digits is not', looksLikeLoginId('10001'), false);
eq('nor seven', looksLikeLoginId('1000011'), false);
eq('nor letters', looksLikeLoginId('10000A'), false);
eq('nor nothing', looksLikeLoginId(''), false);
eq('ids start at 100001', FIRST_LOGIN_ID, 100001);
eq('the first id formats', formatLoginId(100001), '100001');
eq('anything below the first is refused', formatLoginId(99999), null);
eq('and so is a seventh digit', formatLoginId(1000001), null);

/*
 * The sign-in box takes either door while clients are being moved over, so it has to tell
 * them apart without guessing.
 */
eq('an email is recognised as one', looksLikeEmail('a@b.co'), true);
eq('a login id is not an email', looksLikeEmail('100001'), false);
eq('and an email is not a login id', looksLikeLoginId('a@b.co'), false);

// ------------------------------------------------------ the one-time password

/*
 * Deterministic bytes, so what comes out can be checked rather than eyeballed.
 */
const seq = (start = 0) => { let i = start; return (n) => Uint8Array.from({ length: n }, () => (i++) & 0xff); };

const temp = generateTempPassword(seq());
eq('a temporary password is three readable blocks', /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(temp), true);

/*
 * NO 0/O, 1/I/L OR 5/S.
 *
 * A temporary password is read off a screen and typed by somebody else, often over a phone.
 * Every one of those pairs is a support call - and a support call about a password is one
 * where a credential gets read aloud twice.
 */
const many = Array.from({ length: 40 }, (_, i) => generateTempPassword(seq(i * 7))).join('');
eq('no ambiguous characters are ever produced', /[01OILS]/.test(many), false);

/*
 * MODULO BIAS.
 *
 * `byte % 30` is the obvious version and it is not uniform: 256 does not divide 30, so the
 * first sixteen letters come up more often than the rest. A small bias is still a bias in a
 * credential. Feeding every byte value in turn, a biased generator shows it immediately -
 * an unbiased one draws again instead.
 */
const all = (() => { let i = 0; return (n) => Uint8Array.from({ length: n }, () => (i++) % 256); })();
const sample = Array.from({ length: 200 }, () => generateTempPassword(all)).join('').replace(/-/g, '');
const counts = {};
for (const c of sample) counts[c] = (counts[c] || 0) + 1;
const seen = Object.values(counts);
eq('every character in the alphabet turns up', Object.keys(counts).length, 30);
eq('and none is favoured over another', Math.max(...seen) - Math.min(...seen) <= 1, true);

// ---------------------------------------------------------- recovery codes

const codes = generateRecoveryCodes(10);
eq('ten codes by default', codes.length, 10);
eq('each one readable in two blocks', codes.every((c) => /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(c)), true);

/*
 * DISTINCT, not merely ten draws.
 *
 * A repeat means a client is shown ten codes and holds nine, and finds out on the day they
 * are locked out. Proved here with a byte source that REPEATS - the pathological case that
 * ten independent draws would fail - so the guarantee is the code's, not the randomness's.
 */
eq('and all different', new Set(codes).size, 10);
const repeating = () => { let i = 0; return (n) => Uint8Array.from({ length: n }, () => (i++) % 37); };
eq('even when the randomness repeats itself',
   new Set(generateRecoveryCodes(10, repeating())).size, generateRecoveryCodes(10, repeating()).length);

/*
 * Without these, a lost phone is a phone call to the desk and an admin clearing somebody's
 * second factor by hand - which is exactly the moment an attacker rings up pretending to be
 * a client.
 */
eq('a different draw gives different codes',
   generateRecoveryCodes(3, seq(99))[0] === generateRecoveryCodes(3, seq())[0], false);

// ------------------------------------------------------------------- masking

eq('an address is recognisable but not readable', maskEmail('atrader012345@example.com'), 'a••••••5@example.com');
eq('a short name still masks', maskEmail('ab@x.com'), 'a•@x.com');
eq('nothing is nothing', maskEmail(''), '');
eq('and a non-address is nothing', maskEmail('not an email'), '');

// ------------------------------------------------------------------ lockout

/*
 * COUNTED IN THE DATABASE, NOT IN A PROCESS.
 *
 * A lockout that lives in one server's memory is no lockout at all once there are two of
 * them, and this runs on serverless functions where there are always two of them. So the
 * state is passed in, and this only decides.
 */
const now = new Date('2026-12-30T12:00:00Z');
eq('under the limit is not locked', lockState({ failures: 4, lastFailureAt: now }, now).locked, false);
eq('at the limit is locked', lockState({ failures: MAX_ATTEMPTS, lastFailureAt: now }, now).locked, true);
eq('and says until when',
   lockState({ failures: MAX_ATTEMPTS, lastFailureAt: now }, now).until, '2026-12-30T12:15:00.000Z');
eq('the lock expires on its own',
   lockState({ failures: 9, lastFailureAt: '2026-12-30T11:44:00Z' }, now).locked, false);
eq('a fresh login is never locked', lockState({}, now).locked, false);

/*
 * ONE REFUSAL FOR BOTH FAILURES.
 *
 * Never "no such login" and "wrong password" separately. Ids are sequential, so an answer
 * that differs between them is the whole of the work: try 100001 upward and the ones that
 * answer differently are the real accounts.
 */
eq('the refusal names neither cause', /not exist|no such|wrong password|unknown/i.test(SIGN_IN_REFUSAL), false);
eq('and says the pair does not match', SIGN_IN_REFUSAL, 'That login id and password do not match.');

/* --------------------------------------------- what the endpoint may say back

 * THE SIGN-IN ENDPOINT IS NOT A DIRECTORY.
 *
 * It resolves a login id to an account using the service role. The one thing it must never
 * do is hand any of that back: ids are sequential, so an endpoint that returns an email, a
 * name or a user id for "100001" is every client's address for anybody who counts upwards.
 *
 * Checked against the source, because this is the kind of field that gets added later "just
 * for the error message" and nothing would fail.
 */
const endpoint = readFileSync(new URL('../api/signin.js', import.meta.url), 'utf8');
const returned = [...endpoint.matchAll(/return json\(response, \d+, (\{[\s\S]*?\})\);/g)].map((m) => m[1]);
eq('every reply is accounted for', returned.length > 0, true);
eq('no reply carries an email address', returned.some((r) => /\bemail\b/.test(r)), false);
eq('nor a user id', returned.some((r) => /user_id|userId/.test(r)), false);
eq('nor a name', returned.some((r) => /\bname\b/.test(r)), false);

/*
 * An absent login must cost about what a real one does. Returning instantly for an id that
 * does not exist, and slowly for one that does, is the same oracle measured with a stopwatch
 * instead of read off the screen.
 */
eq('an unknown id is not answered instantly', /setTimeout/.test(endpoint), true);

/*
 * The password grant must NOT run on the service role, which would mint a session without
 * ever checking the password — the whole endpoint, bypassed.
 */
eq('the password is checked with the anon key, not the service role',
   /createClient\(url, anon/.test(endpoint), true);

console.log(fail ? `\n${fail} FAILED (${pass} passed)` : `\nall ${pass} passed`);
process.exit(fail ? 1 : 0);
