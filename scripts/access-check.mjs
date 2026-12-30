import { readFileSync, existsSync } from 'node:fs';
import * as access from '../src/lib/access.js';
const { accessState, hasAccess, daysLeft } = access;
let fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    fail++; console.log('FAIL', name, '\n  got ', JSON.stringify(got), '\n  want', JSON.stringify(want));
  } else console.log('ok  ', name);
};
const now = new Date('2026-09-13T12:00:00Z');
const future = '2026-09-27T00:00:00Z';
const past = '2026-09-01T00:00:00Z';

eq('no row at all is no access', hasAccess(null, now), false);
eq('a brand new account holds nothing', accessState({ status: 'none' }, now), 'none');

eq('a running trial is in', accessState({ status: 'trialing', current_period_end: future }, now), 'trialing');
eq('a paid subscription is in', accessState({ status: 'active', current_period_end: future }, now), 'active');

// The expensive one.
eq('an open-ended grant does NOT read as expired',
   accessState({ status: 'active', current_period_end: null }, now), 'active');
eq('and it gets in', hasAccess({ status: 'active', current_period_end: null }, now), true);

eq('a trial past its date is over', accessState({ status: 'trialing', current_period_end: past }, now), 'trial_over');
eq('a subscription past its date has lapsed', accessState({ status: 'active', current_period_end: past }, now), 'lapsed');
eq('neither gets in',
   [hasAccess({ status: 'trialing', current_period_end: past }, now),
    hasAccess({ status: 'active', current_period_end: past }, now)], [false, false]);

eq('a failed payment is not a lock-out', hasAccess({ status: 'past_due', current_period_end: future }, now), true);
eq('but it is not a free pass past the date either',
   hasAccess({ status: 'past_due', current_period_end: past }, now), false);
eq('cancelled is out', hasAccess({ status: 'canceled', current_period_end: future }, now), false);
eq('an unknown status is out, not in', hasAccess({ status: 'wat', current_period_end: future }, now), false);

eq('the period ending exactly now is over',
   hasAccess({ status: 'active', current_period_end: '2026-09-13T12:00:00Z' }, now), false);

/*
 * Free trials were withdrawn. These are the guards against them coming back by accident.
 *
 * Not decoration: the whole point of removing them was that nobody can grant themselves
 * access. A button restored in the browser is a nuisance; an endpoint restored on the
 * server is a free product. Both are checked here, by file, so that putting either one
 * back fails this script rather than going live quietly.
 */
eq('nothing exports a way to decide who may trial', typeof access.canStartTrial, 'undefined');
eq('the self-serve trial endpoint is gone', existsSync(new URL('../api/trial.js', import.meta.url)), false);
eq('so is the trial reminder job', existsSync(new URL('../api/cron/reminders.js', import.meta.url)), false);

const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
eq('the browser never calls a trial endpoint', app.includes('/api/trial'), false);
eq('and offers no trial button', /free trial/i.test(app), false);

const emails = readFileSync(new URL('../src/lib/emails.js', import.meta.url), 'utf8');
eq('no trial letters are left to send',
   ['trial_started:', 'trial_ending:', 'trial_ended:'].filter((k) => emails.includes(k)), []);

const cron = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).crons ?? [];
eq('and nothing is scheduled to chase a trial',
   cron.filter((c) => c.path.includes('reminders')), []);

/*
 * The status itself stays readable, deliberately.
 *
 * `trialing` is still settable from the admin screen and still arrives from Stripe. A row
 * carrying it has to keep meaning "has access" — this is the test that stops a later tidy-up
 * from locking out whoever holds one.
 */
eq('a granted trial still gets in',
   hasAccess({ status: 'trialing', current_period_end: future }, now), true);

eq('days left counts up, not down', daysLeft({ status: 'trialing', current_period_end: future }, now), 14);
eq('open-ended has no days left to show', daysLeft({ status: 'active', current_period_end: null }, now), null);
eq('nor does an account already out', daysLeft({ status: 'active', current_period_end: past }, now), null);

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
