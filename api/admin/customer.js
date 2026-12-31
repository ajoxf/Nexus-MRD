import { adminFrom, json, serviceClient } from "../_supabase.js";

const STAGES = ["new", "trialing", "evaluating", "committed", "paying", "at_risk", "lapsed", "lost"];
const trim = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : null);

/*
 * Save the desk's own notes on a customer.
 *
 * Internal, and unreachable by the person they are about: the table has no row level
 * security policy at all, so only the service role touches it. "Chasing, gone quiet,
 * probably lost" is a note to yourself, and the way to guarantee a customer never reads it
 * is to give the browser no path to the row rather than to remember to filter it out.
 */
export default async function handler(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST." });

  let db;
  try { db = serviceClient(); } catch { return json(response, 503, { error: "Server is not configured." }); }

  const admin = await adminFrom(request, db);
  if (!admin) return json(response, 403, { error: "Not allowed." });

  const body = request.body && typeof request.body === "object" ? request.body : {};
  const userId = typeof body.userId === "string" ? body.userId : "";
  if (!userId) return json(response, 400, { error: "Say which account." });

  /*
   * ---------------------------------------------------------------------------
   * AN ABSENT FIELD IS NOT AN EMPTY ONE
   * ---------------------------------------------------------------------------
   * This used to write every column from the body on every call, so a caller that sent only
   * a name silently erased the notes, the phone number and the stage. That was survivable
   * while the one caller was a form carrying all five fields. It stopped being survivable
   * the moment a second caller existed — renaming somebody from the Logins tab would have
   * wiped the desk's notes on them, with no error and nothing to notice.
   *
   * So: a key the caller did not send leaves its column alone. A key sent empty clears it,
   * which is how somebody deletes a phone number on purpose.
   */
  const { data: existing } = await db
    .from("customers").select("full_name, firm, phone, stage, notes").eq("user_id", userId).maybeSingle();

  const sent = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const keep = (k, bodyKey, max, current) => (sent(bodyKey) ? trim(body[bodyKey], max) : (current ?? null));

  const stage = sent("stage")
    ? (typeof body.stage === "string" && STAGES.includes(body.stage) ? body.stage : "new")
    : (existing?.stage ?? "new");

  const { error } = await db.from("customers").upsert(
    {
      user_id: userId,
      full_name: keep("full_name", "fullName", 120, existing?.full_name),
      firm: keep("firm", "firm", 120, existing?.firm),
      phone: keep("phone", "phone", 40, existing?.phone),
      stage,
      // Capped rather than unbounded: a text box somebody can paste a novel into is a text
      // box somebody eventually pastes a novel into.
      notes: keep("notes", "notes", 4000, existing?.notes),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (error) return json(response, 500, { error: "Could not save that." });

  return json(response, 200, { ok: true });
}
