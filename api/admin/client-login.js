import { adminFrom, json, serviceClient } from "../_supabase.js";
import { generateTempPassword, looksLikeLoginId } from "../../src/lib/logins.js";

/*
 * Issuing and repairing a client's login, from the admin screen.
 *
 * ---------------------------------------------------------------------------
 * WHY THE DESK ISSUES THE ID RATHER THAN CHOOSING IT
 * ---------------------------------------------------------------------------
 * An admin who types the id picks something memorable, and memorable means guessable: 1001,
 * the client's initials, the year they joined. Ids are sequential and public to whoever
 * holds one, so the only protection is that knowing a client does not tell you their id.
 * The sequence decides; nobody chooses.
 *
 * Every action here is one a person does on behalf of somebody who cannot do it themselves
 * — issue a login, reset a forgotten password, clear a lockout — so every one of them is
 * gated on the admins table, checked on the server with the service role, never on anything
 * the browser claimed.
 */
const ACTIONS = ["issue", "reset-password", "clear-lockout", "clear-2fa", "suspend", "resume"];

export default async function handler(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST." });

  let db;
  try { db = serviceClient(); } catch { return json(response, 503, { error: "Server is not configured." }); }

  const admin = await adminFrom(request, db);
  if (!admin) return json(response, 403, { error: "Not allowed." });

  const body = request.body && typeof request.body === "object" ? request.body : {};
  const action = typeof body.action === "string" ? body.action : "";
  const userId = typeof body.userId === "string" ? body.userId.trim() : "";
  if (!ACTIONS.includes(action)) return json(response, 400, { error: `Say which: ${ACTIONS.join(", ")}` });
  if (!userId) return json(response, 400, { error: "Say which account." });

  const { data: who } = await db.auth.admin.getUserById(userId);
  if (!who?.user) return json(response, 404, { error: "No such account." });

  const { data: existing } = await db
    .from("client_logins").select("user_id, login_id, status").eq("user_id", userId).maybeSingle();

  if (action === "issue") {
    /*
     * One login per account, and saying so rather than quietly issuing a second.
     *
     * A second id for an account that already has one would work — both resolve to the same
     * user — and the client would hold two numbers, one of which the desk has forgotten.
     */
    if (existing) return json(response, 409, { error: `That account already has login ${existing.login_id}.` });

    const { data: next, error: seqError } = await db.rpc("next_login_id");
    const loginId = typeof next === "string" ? next : "";
    if (seqError || !looksLikeLoginId(loginId)) {
      return json(response, 503, { error: "Could not draw a login id. Has migration 0016 been applied?" });
    }

    const tempPassword = generateTempPassword();

    /*
     * The row FIRST, the password second.
     *
     * The other way round changes the client's password and then, if the insert fails,
     * leaves them unable to sign in with the password they had and with no id to use
     * instead — locked out of a live book by a failed write. This way a failed insert
     * changes nothing, and a failed password change leaves a row that the reset action
     * below fixes.
     */
    const { error: insertError } = await db.from("client_logins").insert({
      user_id: userId,
      login_id: loginId,
      recovery_email: typeof body.recoveryEmail === "string" && body.recoveryEmail.trim()
        ? body.recoveryEmail.trim()
        : who.user.email ?? null,
      must_change_password: true,
      created_by: admin.id,
    });
    if (insertError) return json(response, 500, { error: "Could not save that login." });

    const { error: pwError } = await db.auth.admin.updateUserById(userId, { password: tempPassword });
    if (pwError) {
      return json(response, 500, {
        error: `Login ${loginId} was created but the temporary password could not be set. Use "Reset password" on it.`,
        loginId,
      });
    }

    /*
     * Shown once and never stored.
     *
     * Supabase keeps a hash; this plain text exists only in this reply. Writing it anywhere
     * — a log, a column, an email — is a credential at rest that nobody needs, and the desk
     * can always issue another.
     */
    return json(response, 200, { ok: true, loginId, tempPassword, mustChange: true });
  }

  if (!existing) return json(response, 404, { error: "That account has no login id yet." });

  if (action === "reset-password") {
    const tempPassword = generateTempPassword();
    const { error: pwError } = await db.auth.admin.updateUserById(userId, { password: tempPassword });
    if (pwError) return json(response, 500, { error: "Could not reset that password." });
    // Reset clears the lockout too: a client who has forgotten their password has usually
    // just spent five attempts proving it.
    await db.from("client_logins")
      .update({ must_change_password: true, failures: 0, last_failure_at: null })
      .eq("user_id", userId);
    return json(response, 200, { ok: true, loginId: existing.login_id, tempPassword, mustChange: true });
  }

  if (action === "clear-lockout") {
    const { error } = await db.from("client_logins")
      .update({ failures: 0, last_failure_at: null }).eq("user_id", userId);
    if (error) return json(response, 500, { error: "Could not clear that." });
    return json(response, 200, { ok: true, loginId: existing.login_id });
  }

  if (action === "clear-2fa") {
    /*
     * The last resort, and the one an attacker will ask for.
     *
     * A client with a lost phone and recovery codes needs nobody: they spend a code and
     * enrol the new phone themselves. This is for the one who has lost both — and because
     * it is a phone call asking to have a second factor removed, it is exactly the call a
     * confident stranger makes. The desk is the check; the software's job is to make sure
     * the desk knows that is what it is doing.
     *
     * Their recovery codes go too. Leaving the old set live would hand somebody ten ways
     * past the factor they are about to enrol.
     */
    const { data: factors, error: listError } = await db.auth.admin.mfa.listFactors({ userId });
    if (listError) return json(response, 500, { error: "Could not read their authenticator." });
    for (const f of factors?.factors ?? []) {
      await db.auth.admin.mfa.deleteFactor({ userId, id: f.id });
    }
    await db.from("client_recovery_codes").delete().eq("user_id", userId);
    return json(response, 200, {
      ok: true,
      loginId: existing.login_id,
      cleared: (factors?.factors ?? []).length,
    });
  }

  const status = action === "suspend" ? "suspended" : "active";
  const { error } = await db.from("client_logins").update({ status }).eq("user_id", userId);
  if (error) return json(response, 500, { error: "Could not save that." });
  /*
   * Suspending stops the login, not the account.
   *
   * Their data is untouched and their email door — while it is still open — still works.
   * This is a tap, not a demolition, and the difference matters when it is used on the
   * strength of a phone call that turns out to be nothing.
   */
  return json(response, 200, { ok: true, loginId: existing.login_id, status });
}
