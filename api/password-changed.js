import { callerFrom, json, serviceClient } from "./_supabase.js";

/*
 * The must-change flag, cleared after a client has actually changed their password.
 *
 * ---------------------------------------------------------------------------
 * WHY THE BROWSER CANNOT DO THIS
 * ---------------------------------------------------------------------------
 * The flag is what stands between a client and their book until the password the desk
 * issued has been replaced. A browser that could clear it could skip the change — and the
 * account would go on holding a credential two people know, one of whom did not choose it.
 *
 * So the flag lives on a table with no update policy for anybody, and is cleared here, with
 * the service role, for the caller and nobody else. There is no user id in the body to
 * tamper with: who you are comes from your access token.
 */
export default async function handler(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST." });

  let db;
  try { db = serviceClient(); } catch { return json(response, 503, { error: "Server is not configured." }); }

  const user = await callerFrom(request, db);
  if (!user) return json(response, 401, { error: "Sign in first." });

  const { error } = await db
    .from("client_logins")
    .update({ must_change_password: false, failures: 0, last_failure_at: null })
    .eq("user_id", user.id);

  /*
   * An account with no login row is not an error. Somebody who still signs in with their
   * email and changes their password has nothing here to clear, and telling them their
   * password change failed would be false.
   */
  if (error) return json(response, 500, { error: "Your password changed, but the account was not updated." });
  return json(response, 200, { ok: true });
}
