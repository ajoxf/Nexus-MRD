import { createHash } from "node:crypto";
import { callerFrom, json, serviceClient } from "./_supabase.js";
import { generateRecoveryCodes } from "../src/lib/logins.js";

/*
 * Ten one-time codes, so a lost phone is not a phone call to the desk.
 *
 * Supabase runs the authenticator app itself and does not do recovery codes. Without them
 * every lost phone becomes an admin clearing somebody's second factor by hand — which is
 * exactly the moment an attacker rings up pretending to be a client.
 *
 * Issued for the caller and nobody else: who you are comes from your access token, and
 * there is no user id in the body to tamper with.
 */
export const hashCode = (code) =>
  createHash("sha256").update(String(code).trim().toUpperCase()).digest("hex");

export default async function handler(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST." });

  let db;
  try { db = serviceClient(); } catch { return json(response, 503, { error: "Server is not configured." }); }

  const user = await callerFrom(request, db);
  if (!user) return json(response, 401, { error: "Sign in first." });

  const codes = generateRecoveryCodes(10);

  /*
   * The old ones go first, in the same breath.
   *
   * Issuing a fresh set while the previous set still works doubles the number of ways in
   * and halves the point of regenerating them — which somebody does precisely because they
   * think the old ones are compromised.
   */
  const { error: clearError } = await db.from("client_recovery_codes").delete().eq("user_id", user.id);
  if (clearError) return json(response, 503, { error: "Could not prepare your recovery codes." });

  const { error } = await db.from("client_recovery_codes")
    .insert(codes.map((c) => ({ user_id: user.id, code_hash: hashCode(c) })));
  if (error) return json(response, 500, { error: "Could not save your recovery codes." });

  /*
   * Shown once. Only the hash is kept, so a desk asked "what were my codes" can only answer
   * "here are ten new ones" — which is the right answer.
   */
  return json(response, 200, { ok: true, codes });
}
