import crypto from "node:crypto";
import { json, serviceClient, callerFrom } from "./_supabase.js";
import { balancePath, prehash, okxTimestamp, readBalance, toSnapshotRow, OKX_DEFAULT_HOST, OkxError } from "../src/lib/okx.js";

/*
 * "Record now": one margin reading, taken on demand.
 *
 * ---------------------------------------------------------------------------
 * WHY IT EXISTS ALONGSIDE THE CRON
 * ---------------------------------------------------------------------------
 * Two reasons, and the second is the real one.
 *
 * It proves the key works. Without this, the first thing anybody learns about a wrong
 * passphrase is an empty panel the morning after.
 *
 * And a once-a-day snapshot can only ever see the close. A day that ended comfortably can
 * have passed through 40% unutilized at lunchtime, and that is the reading somebody goes
 * looking for afterwards — but only if it was taken. This is how a trader records the
 * moment that matters while it is happening, and dailySeries() keeps the day's worst
 * alongside its close precisely so it is not lost again.
 *
 * ---------------------------------------------------------------------------
 * WHO MAY CALL IT
 * ---------------------------------------------------------------------------
 * The one trader whose key it is, proven from their access token rather than claimed in
 * the body. The key is a single account's, held in the server's environment: anybody else
 * signed in would otherwise be reading somebody else's exchange account through our server
 * and writing it onto their own row.
 */
const HOST = () => (process.env.OKX_HOST || OKX_DEFAULT_HOST).replace(/\/+$/, "");

export default async function handler(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST." });

  let db;
  try { db = serviceClient(); } catch { return json(response, 503, { error: "Server is not configured." }); }

  const user = await callerFrom(request, db);
  if (!user) return json(response, 401, { error: "Sign in first." });

  const key = process.env.OKX_API_KEY;
  const apiSecret = process.env.OKX_API_SECRET;
  const passphrase = process.env.OKX_API_PASSPHRASE;
  const owner = process.env.OKX_USER_ID;

  const missing = [
    !key && "OKX_API_KEY", !apiSecret && "OKX_API_SECRET",
    !passphrase && "OKX_API_PASSPHRASE", !owner && "OKX_USER_ID",
  ].filter(Boolean);
  if (missing.length) return json(response, 503, { error: `OKX is not configured: ${missing.join(", ")} not set.` });

  /*
   * Whose key it is, checked on the server against the signed-in user. Not a courtesy: the
   * environment holds ONE account's credentials, so letting any signed-in account press this
   * would hand them a reading of a stranger's exchange balance.
   */
  if (user.id !== owner) return json(response, 403, { error: "This OKX key belongs to another account." });

  const path = balancePath();
  const timestamp = okxTimestamp();
  const sign = crypto.createHmac("sha256", apiSecret).update(prehash({ timestamp, method: "GET", path })).digest("base64");

  let payload, status;
  try {
    const r = await fetch(`${HOST()}${path}`, {
      method: "GET",
      headers: {
        "OK-ACCESS-KEY": key,
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": timestamp,
        "OK-ACCESS-PASSPHRASE": passphrase,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(15000),
    });
    status = r.status;
    payload = await r.text();
  } catch (e) {
    return json(response, 502, { error: `Could not reach OKX: ${e.message}` });
  }

  let snap;
  try { snap = readBalance(payload); }
  catch (e) {
    // OKX's own words where it gave them, so a wrong passphrase says so rather than
    // arriving as a blank panel.
    return json(response, 502, { error: e.message, code: e instanceof OkxError ? e.code : null, httpStatus: status });
  }

  const row = toSnapshotRow(snap, { userId: owner, source: "api" });
  const { data, error } = await db
    .from("okx_snapshots")
    .upsert(row, { onConflict: "user_id,u_time", ignoreDuplicates: true })
    .select("id");
  if (error) return json(response, 500, { error: `Could not store the snapshot: ${error.message}` });

  const free = snap.adjEq !== null && snap.imr !== null && snap.adjEq > 0
    ? +((snap.adjEq - snap.imr) / snap.adjEq).toFixed(4) : null;

  return json(response, 200, {
    stored: (data || []).length > 0,
    // OKX had not moved since the last reading, so there was nothing new to keep. Not a
    // failure, and worth saying rather than showing a button that appears to do nothing.
    repeat: (data || []).length === 0,
    takenAt: row.taken_at,
    adjEq: snap.adjEq,
    imr: snap.imr,
    mmr: snap.mmr,
    unutilizedMargin: free,
  });
}
