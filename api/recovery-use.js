import { callerFrom, json, serviceClient } from "./_supabase.js";
import { hashCode } from "./recovery-codes.js";

/*
 * Spending a recovery code when the authenticator is gone.
 *
 * ---------------------------------------------------------------------------
 * WHAT A CODE BUYS, AND WHAT IT DOES NOT
 * ---------------------------------------------------------------------------
 * It does not sign anybody in, and it cannot: the second factor is enforced in the token
 * Supabase issues, and nothing here can mint one. What a code does is REMOVE the factor the
 * client can no longer use, so they can enrol the new phone in their hand.
 *
 * So the client still needs their password — this is reached from a signed-in session that
 * has not cleared its second factor yet. A code alone is worth nothing to somebody who
 * found it written down.
 */
export default async function handler(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST." });

  let db;
  try { db = serviceClient(); } catch { return json(response, 503, { error: "Server is not configured." }); }

  const user = await callerFrom(request, db);
  if (!user) return json(response, 401, { error: "Sign in first." });

  const body = request.body && typeof request.body === "object" ? request.body : {};
  const code = typeof body.code === "string" ? body.code : "";
  if (!code.trim()) return json(response, 400, { error: "Type one of your recovery codes." });

  /*
   * Matched on the hash, and SPENT by the same statement that finds it.
   *
   * Read-then-write would let two requests arriving together both see an unused code and
   * both succeed — one code, two uses. `.is("used_at", null)` inside the update makes the
   * database decide, and exactly one of them comes back with a row.
   */
  const { data: spent, error } = await db
    .from("client_recovery_codes")
    .update({ used_at: new Date().toISOString() })
    .eq("user_id", user.id)
    .eq("code_hash", hashCode(code))
    .is("used_at", null)
    .select("id");
  if (error) return json(response, 500, { error: "Could not check that code." });
  if (!spent || spent.length === 0) {
    // One refusal for "wrong" and "already used". Which it was tells somebody holding a
    // list of codes which ones are still live.
    return json(response, 401, { error: "That code is not usable." });
  }

  /*
   * Every factor goes, not just the one they named — a client with a lost phone cannot tell
   * you which of two enrolments it held, and leaving one behind leaves them exactly as stuck.
   */
  const { data: factors } = await db.auth.admin.mfa.listFactors({ userId: user.id });
  for (const f of factors?.factors ?? []) {
    await db.auth.admin.mfa.deleteFactor({ userId: user.id, id: f.id });
  }

  const { count } = await db
    .from("client_recovery_codes")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id)
    .is("used_at", null);

  return json(response, 200, { ok: true, left: count ?? 0 });
}
