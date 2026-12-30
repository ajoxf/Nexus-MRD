import { createClient } from "@supabase/supabase-js";
import { json, serviceClient } from "./_supabase.js";
import {
  normaliseLoginId, looksLikeLoginId, lockState,
  SIGN_IN_REFUSAL, LOCKED_OUT, MAX_ATTEMPTS,
} from "../src/lib/logins.js";

/*
 * Sign in with a login id.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS ON THE SERVER AT ALL
 * ---------------------------------------------------------------------------
 * The browser could do this itself if a login id could be turned into an email address in
 * front of the user — but the address is the client's real one, used for their receipts and
 * handed to Stripe, and a public lookup from "100001" to somebody's email is a list of every
 * client's address for anybody who counts upwards from 100001.
 *
 * So the resolution happens here, with the service role, and the browser is handed a session
 * and never an address.
 *
 * The EMAIL DOOR IS UNTOUCHED. A client who still signs in with their address goes through
 * Supabase directly from the browser as they always have; this endpoint is the second door,
 * open alongside it, so nobody is locked out of a live book while the desk moves people over.
 */
export default async function handler(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST." });

  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  let db;
  try {
    db = serviceClient();
    if (!url || !anon) throw new Error("no anon key");
  } catch {
    return json(response, 503, { error: "Sign-in is not available right now. This is on us." });
  }

  const body = request.body && typeof request.body === "object" ? request.body : {};
  const loginId = normaliseLoginId(body.loginId);
  const password = typeof body.password === "string" ? body.password : "";

  /*
   * A badly-shaped id is refused with the SAME words as a wrong password.
   *
   * Anything else is an oracle: ids are sequential, so an answer that differs between "no
   * such login" and "wrong password" lets somebody count upwards from 100001 and read off
   * every account that exists. The shape check is here to avoid a pointless lookup, not to
   * tell the caller anything.
   */
  if (!looksLikeLoginId(loginId) || !password) return json(response, 401, { error: SIGN_IN_REFUSAL });

  const { data: row, error: readError } = await db
    .from("client_logins")
    .select("user_id, status, failures, last_failure_at, must_change_password")
    .eq("login_id", loginId)
    .maybeSingle();
  if (readError) return json(response, 503, { error: "Sign-in is not available right now. This is on us." });

  /*
   * No row is still a password check's worth of waiting.
   *
   * Returning instantly for an id that does not exist, and slowly for one that does, is the
   * same oracle measured with a stopwatch instead of read off the screen. The work below is
   * what an existing account costs, so an absent one is made to cost something too.
   */
  if (!row) {
    await new Promise((r) => setTimeout(r, 250));
    return json(response, 401, { error: SIGN_IN_REFUSAL });
  }

  const lock = lockState(row);
  if (lock.locked) return json(response, 429, { error: LOCKED_OUT, until: lock.until });

  /*
   * Suspended reads as a refusal, not as "this account is suspended".
   *
   * Somebody holding a stolen id learns nothing; the client, who knows their password is
   * right, rings the desk — which is what you want to happen.
   */
  if (row.status !== "active") return json(response, 401, { error: SIGN_IN_REFUSAL });

  const { data: who, error: lookupError } = await db.auth.admin.getUserById(row.user_id);
  const email = who?.user?.email;
  if (lookupError || !email) return json(response, 401, { error: SIGN_IN_REFUSAL });

  // A fresh anon client: the password grant must not run on the service role, which would
  // mint a session without ever checking the password.
  const pub = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: signed, error: signInError } = await pub.auth.signInWithPassword({ email, password });

  if (signInError || !signed?.session) {
    const failures = (Number(row.failures) || 0) + 1;
    await db.from("client_logins")
      .update({ failures, last_failure_at: new Date().toISOString() })
      .eq("user_id", row.user_id);
    const now = lockState({ failures, lastFailureAt: new Date().toISOString() });
    return json(response, now.locked ? 429 : 401,
      now.locked ? { error: LOCKED_OUT, until: now.until } : { error: SIGN_IN_REFUSAL, left: Math.max(0, MAX_ATTEMPTS - failures) });
  }

  // Cleared on the way in, so yesterday's wrong guesses never lock out a client who knows
  // their password.
  await db.from("client_logins")
    .update({ failures: 0, last_failure_at: null, last_sign_in_at: new Date().toISOString() })
    .eq("user_id", row.user_id);

  /*
   * The session goes back, and nothing else does.
   *
   * No email, no user id, no name — the browser gets what it needs to be signed in and not
   * one field that would turn this endpoint into a directory.
   */
  return json(response, 200, {
    ok: true,
    mustChangePassword: Boolean(row.must_change_password),
    session: {
      access_token: signed.session.access_token,
      refresh_token: signed.session.refresh_token,
    },
  });
}
