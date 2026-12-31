/*
 * Signing in with a number the desk issued, rather than an email address.
 *
 * ---------------------------------------------------------------------------
 * WHY THE EMAIL ADDRESS STAYS WHERE IT IS
 * ---------------------------------------------------------------------------
 * The obvious way to do this is to rewrite the account's email to something like
 * `100001@accounts.internal` so the browser can work it out from the login id and sign in
 * normally. It is also wrong here: `auth.users.email` is what Stripe is handed as the
 * customer's address at checkout, what a receipt is sent to, what a crypto invoice carries
 * and what a referral records. Rewriting it would put an internal alias in front of a
 * payment processor and send a client's receipts nowhere.
 *
 * So the email stays untouched and a login id is kept BESIDE it. A client types a number and
 * a password; the server resolves the number to the account and signs in on their behalf.
 * The address never reaches the browser, and an account whose login id is removed is exactly
 * where it was before — which is what makes this reversible on a live desk.
 *
 * Pure: formats, validation and credential generation, with randomness handed in so it can
 * be proved rather than hoped at.
 */

/**
 * Login ids are six digits, issued in sequence from 100001, and never reused.
 *
 * Six digits is a million accounts and is short enough to read down a phone line. Sequence
 * rather than anything derived from a name: a login id that can be guessed from who somebody
 * is halves an attacker's work before they start, and reuse would hand a new client the
 * history of an old one in every log the desk keeps.
 */
export const LOGIN_ID_RE = /^\d{6}$/;
export const FIRST_LOGIN_ID = 100001;

/** What somebody typed, tidied into what we store. Spaces and dashes are not a wrong id. */
export const normaliseLoginId = (input) => String(input ?? "").replace(/[\s-]/g, "");

export const looksLikeLoginId = (v) => LOGIN_ID_RE.test(normaliseLoginId(v));

/** Does this look like an email rather than a login id? Used to tell the two doors apart. */
export const looksLikeEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v ?? "").trim());

/*
 * ---------------------------------------------------------------------------
 * AN ADDRESS THAT CANNOT EXIST, FOR AN ACCOUNT THAT DOES NOT NEED ONE
 * ---------------------------------------------------------------------------
 * Supabase requires every account to carry an email address and enforces that no two
 * accounts share one — a unique index in its own schema, not a setting anybody can turn
 * off. That is a sensible rule for a product where the address IS the login. Here it is
 * not: a client signs in with six digits, and the desk may well be onboarding three
 * traders at one firm who share a single address, or a client who has no address to give.
 *
 * So the address Supabase holds and the address the desk writes to are separated. When
 * the desk gives no usable address, the account gets one of these instead: unique by
 * construction, because the login id already is.
 *
 * `.invalid` is reserved by RFC 2606 precisely so that it can never be registered and can
 * never route. A typo'd real domain could one day belong to somebody who starts receiving
 * a stranger's password resets; this cannot, ever.
 */
export const SYNTHETIC_EMAIL_DOMAIN = "logins.nexus.invalid";

export const syntheticEmailFor = (loginId) => `${normaliseLoginId(loginId)}@${SYNTHETIC_EMAIL_DOMAIN}`;

export const isSyntheticEmail = (v) =>
  String(v ?? "").trim().toLowerCase().endsWith(`@${SYNTHETIC_EMAIL_DOMAIN}`);

/**
 * The address a human would actually read, or nothing.
 *
 * Deliberately returns null rather than a synthetic address. Every caller of this is about
 * to put the result in front of a person or into a message — a receipt, a reset, a line in
 * the admin table — and `100003@logins.nexus.invalid` is worse than an honest blank in all
 * three. A blank says "we have no address for them", which is true and actionable; the
 * synthetic one says "here is where to write", which is false.
 */
export function contactEmailOf({ authEmail = null, recoveryEmail = null } = {}) {
  for (const candidate of [recoveryEmail, authEmail]) {
    const v = String(candidate ?? "").trim();
    if (v && looksLikeEmail(v) && !isSyntheticEmail(v)) return v.toLowerCase();
  }
  return null;
}

/**
 * Deliberately excludes 0/O, 1/I/L and 5/S.
 *
 * A temporary password is read off a screen and typed by somebody else, often over a phone.
 * Every one of those pairs is a support call, and a support call about a password is one
 * where somebody ends up reading a credential aloud twice.
 */
const ALPHABET = "23456789ABCDEFGHJKMNPQRTUVWXYZ";

/**
 * Random characters, without modulo bias.
 *
 * `bytes[i] % ALPHABET.length` is the obvious version and it is not uniform: 256 does not
 * divide 30, so the first sixteen letters come up fractionally more often than the rest.
 * That is a small bias and it is still a bias in a credential, so values that would skew it
 * are drawn again instead.
 */
function pick(n, bytes) {
  const limit = Math.floor(256 / ALPHABET.length) * ALPHABET.length;
  let out = "";
  let pool = bytes(n * 2);
  let i = 0;
  while (out.length < n) {
    if (i >= pool.length) { pool = bytes(n * 2); i = 0; }
    const b = pool[i++];
    if (b < limit) out += ALPHABET[b % ALPHABET.length];
  }
  return out;
}

const cryptoBytes = (n) => {
  const a = new Uint8Array(n);
  globalThis.crypto.getRandomValues(a);
  return a;
};

/**
 * The one-time password an admin hands over.
 *
 * Twelve characters of this alphabet is about 59 bits, which is far more than a password
 * that must be changed at first sign-in needs — but it is generated once, read once, and the
 * cost of making it long is nil, while the cost of making it guessable is the account.
 */
export const generateTempPassword = (bytes = cryptoBytes) =>
  `${pick(4, bytes)}-${pick(4, bytes)}-${pick(4, bytes)}`;

/**
 * Recovery codes, shown once at enrolment.
 *
 * Without these, a lost phone is a phone call to the desk and an admin clearing somebody's
 * second factor by hand — which is the moment an attacker rings up pretending to be a
 * client. Ten codes is enough that running out is not a thing that happens.
 */
export function generateRecoveryCodes(count = 10, bytes = cryptoBytes) {
  /*
   * DISTINCT, not merely ten draws.
   *
   * With real randomness a collision is vanishingly unlikely, so the obvious version — ten
   * independent draws — is almost always right. Almost always is the wrong standard for a
   * credential: a repeat means a client is shown ten codes and holds nine, and finds out on
   * the day they are locked out. Cheap to guarantee, so it is guaranteed.
   */
  const out = new Set();
  let guard = 0;
  while (out.size < count && guard < count * 50) {
    out.add(`${pick(5, bytes)}-${pick(5, bytes)}`);
    guard += 1;
  }
  return [...out];
}

/** Formats a sequence number as a login id. */
export const formatLoginId = (n) => {
  const x = Math.trunc(Number(n));
  if (!Number.isFinite(x) || x < FIRST_LOGIN_ID) return null;
  const s = String(x);
  return s.length === 6 ? s : null;
};

/**
 * An email with most of it taken out, for the admin list.
 *
 * The desk needs to recognise a client's recovery address; it does not need the whole thing
 * on a screen that gets shared, screenshotted and sat behind somebody in an office.
 */
export function maskEmail(email) {
  const s = String(email ?? "").trim();
  const at = s.lastIndexOf("@");
  if (at < 1) return "";
  const name = s.slice(0, at), domain = s.slice(at + 1);
  const head = name.slice(0, 1);
  const tail = name.length > 2 ? name.slice(-1) : "";
  return `${head}${"•".repeat(Math.max(1, Math.min(6, name.length - (tail ? 2 : 1))))}${tail}@${domain}`;
}

/*
 * What a sign-in attempt is allowed to say back.
 *
 * Never "no such login" or "wrong password" separately. The first tells an attacker which
 * ids exist, which is the whole of the work when ids are sequential — try 100001 upward and
 * the ones that answer differently are real accounts.
 */
export const SIGN_IN_REFUSAL = "That login id and password do not match.";
export const LOCKED_OUT = "Too many attempts. This login is locked for 15 minutes.";

/** How many wrong attempts before a login stops answering, and for how long. */
export const MAX_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;

/**
 * Is this login locked right now, given its recent failures?
 *
 * Counted in the database rather than in the browser or a server's memory: a lockout that
 * lives in one process is no lockout at all once there are two of them, and this runs on
 * serverless functions where there are always two of them.
 */
export function lockState({ failures = 0, lastFailureAt = null } = {}, now = new Date()) {
  if (failures < MAX_ATTEMPTS) return { locked: false, until: null };
  const last = lastFailureAt ? new Date(lastFailureAt).getTime() : 0;
  const until = last + LOCK_MINUTES * 60000;
  if (!Number.isFinite(until) || until <= now.getTime()) return { locked: false, until: null };
  return { locked: true, until: new Date(until).toISOString() };
}
