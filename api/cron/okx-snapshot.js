import crypto from "node:crypto";
import { json, serviceClient } from "../_supabase.js";
import { balancePath, prehash, okxTimestamp, readBalance, toSnapshotRow, OKX_DEFAULT_HOST, OkxError } from "../../src/lib/okx.js";

/*
 * The daily reading of OKX's margin.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS RUNS ON A SCHEDULE RATHER THAN WHEN SOMEBODY ASKS
 * ---------------------------------------------------------------------------
 * Orient states Total IM on every daily statement, so its margin history can be rebuilt
 * from files at any time. OKX publishes no past initial margin anywhere — not in the
 * monthly statement, which is a balance snapshot, and not in any export. A day that is not
 * recorded is a day that cannot be recovered, so this runs whether or not anybody is
 * looking, and the series starts the day the key goes in.
 *
 * ---------------------------------------------------------------------------
 * THE KEY
 * ---------------------------------------------------------------------------
 * Three secrets, server side only, with no VITE_ prefix so Vite cannot embed them in the
 * browser bundle even by accident. Read-only is all this needs: it calls one endpoint and
 * places no orders. If these ever appear in dist/, they are public and must be rotated.
 *
 * Do NOT bind the key to an IP address. This runs on Vercel, whose egress address rotates,
 * so an allowlist appears to work and then fails unpredictably weeks later — the same trap
 * the Cregis notes in .env.example describe at length. OKX expires unused keys that carry
 * trade or withdraw permission; a read-only key is not named in that rule.
 */
const HOST = () => (process.env.OKX_HOST || OKX_DEFAULT_HOST).replace(/\/+$/, "");

export default async function handler(request, response) {
  /*
   * Cron requests carry a secret Vercel sets. This endpoint reveals nothing, but an open URL
   * that calls an exchange on a schedule is a button anybody on the internet could press,
   * and OKX rate limits by key rather than by caller.
   */
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const given = (request.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (given !== secret) return json(response, 401, { error: "Not allowed." });
  }

  const key = process.env.OKX_API_KEY;
  const apiSecret = process.env.OKX_API_SECRET;
  const passphrase = process.env.OKX_API_PASSPHRASE;
  /*
   * Whose account this is. Named explicitly rather than guessed at: the key belongs to one
   * trader, and attaching their margin history to whoever happens to be the only admin is
   * the kind of assumption that is right until the day a second admin is added.
   */
  const userId = process.env.OKX_USER_ID;

  const missing = [
    !key && "OKX_API_KEY", !apiSecret && "OKX_API_SECRET",
    !passphrase && "OKX_API_PASSPHRASE", !userId && "OKX_USER_ID",
  ].filter(Boolean);
  if (missing.length) return json(response, 503, { error: `OKX is not configured: ${missing.join(", ")} not set.` });

  let db;
  try { db = serviceClient(); } catch { return json(response, 503, { error: "Server is not configured." }); }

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
    // A snapshot missed is a gap that cannot be filled later, so say so plainly rather
    // than returning a cheerful 200 that a cron dashboard would show as a success.
    return json(response, 502, { error: `Could not reach OKX: ${e.message}` });
  }

  let snap;
  try { snap = readBalance(payload); }
  catch (e) {
    const code = e instanceof OkxError ? e.code : null;
    return json(response, 502, { error: e.message, code, httpStatus: status });
  }

  /*
   * u_time identifies the STATE, not the reading: two calls with nothing traded in between
   * describe one moment, and the unique index on (user_id, u_time) means a retry — or a
   * "Record now" pressed beside the cron — adds nothing rather than a duplicate row.
   */
  const row = toSnapshotRow(snap, { userId, source: "api" });
  const { data, error } = await db
    .from("okx_snapshots")
    .upsert(row, { onConflict: "user_id,u_time", ignoreDuplicates: true })
    .select("id");
  if (error) return json(response, 500, { error: `Could not store the snapshot: ${error.message}` });

  const free = snap.adjEq !== null && snap.imr !== null && snap.adjEq > 0
    ? +((snap.adjEq - snap.imr) / snap.adjEq).toFixed(4) : null;

  return json(response, 200, {
    stored: (data || []).length > 0,
    repeat: (data || []).length === 0,   // the same OKX state we already hold
    takenAt: row.taken_at,
    uTime: row.u_time,
    adjEq: snap.adjEq,
    imr: snap.imr,
    mmr: snap.mmr,
    // Null, never 0, when OKX did not state a figure — see src/lib/okx.js.
    unutilizedMargin: free,
  });
}
