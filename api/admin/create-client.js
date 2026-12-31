import { adminFrom, json, serviceClient } from "../_supabase.js";
import { generateTempPassword, looksLikeEmail, looksLikeLoginId, syntheticEmailFor } from "../../src/lib/logins.js";

const trim = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/*
 * Create a client outright: the account, the access and the login, in one press.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS AT ALL
 * ---------------------------------------------------------------------------
 * Before this, onboarding ran backwards. The client went to a public sign-up form, chose
 * their own password and registered an email, and only THEN could the desk issue them the
 * six-digit id they are supposed to sign in with. Three steps, two of which the desk could
 * not perform, in a product whose entire premise is that the desk issues the credential.
 *
 * It also meant the desk could not onboard anybody who was sitting in front of them, and
 * could not act until a client had correctly typed their own address into a form.
 *
 * ---------------------------------------------------------------------------
 * THE ORDER OF OPERATIONS, WHICH IS THE WHOLE DIFFICULTY
 * ---------------------------------------------------------------------------
 * Four things have to happen and any of them can fail. Done carelessly, a failure halfway
 * leaves an account that exists, holds a password nobody knows, and has no id to sign in
 * with — a ghost in the accounts list that the desk cannot fix from any screen.
 *
 * So: draw the id first (cheap, reversible, and the thing most likely to reveal a missing
 * migration), then create the account, then claim the id. If claiming the id fails, the
 * account created seconds ago is deleted again, because a half-made client is worse than
 * no client. Access and CRM details are written last and are not worth failing over — an
 * account that exists with a login that works is recoverable from the screens; one that
 * does not exist is not.
 */
export default async function handler(request, response) {
  if (request.method !== "POST") return json(response, 405, { error: "Use POST." });

  let db;
  try { db = serviceClient(); } catch { return json(response, 503, { error: "Server is not configured." }); }

  const admin = await adminFrom(request, db);
  if (!admin) return json(response, 403, { error: "Not allowed." });

  const body = request.body && typeof request.body === "object" ? request.body : {};
  const email = trim(body.email, 254).toLowerCase();
  const fullName = trim(body.fullName, 120);
  const firm = trim(body.firm, 120);
  const whatsapp = trim(body.whatsapp, 40);
  const grantAccess = body.grantAccess !== false;

  if (!fullName) return json(response, 400, { error: "Give them a name." });
  /*
   * An address is optional, but a thing typed into the box has to be an address.
   *
   * Blank means "they have none" and is a real answer. Nonsense in the box means a typo,
   * and accepting it would store a contact address that silently reaches nobody.
   */
  if (email && !looksLikeEmail(email)) {
    return json(response, 400, { error: "That email address does not look right. Leave it blank if they have none." });
  }

  /*
   * The id is drawn BEFORE the account exists.
   *
   * Drawing it afterwards means discovering that migration 0016 was never applied while
   * holding a freshly created account that now has to be cleaned up. This way the only
   * cost of that failure is a consumed sequence number, which nobody will ever notice.
   */
  const { data: next, error: seqError } = await db.rpc("next_login_id");
  const loginId = typeof next === "string" ? next : "";
  if (seqError || !looksLikeLoginId(loginId)) {
    return json(response, 503, { error: "Could not draw a login id. Has migration 0016 been applied?" });
  }

  const tempPassword = generateTempPassword();

  /*
   * ---------------------------------------------------------------------------
   * THE ADDRESS SUPABASE HOLDS IS NOT THE ADDRESS THE DESK WRITES TO
   * ---------------------------------------------------------------------------
   * Supabase requires one address per account and refuses to let two accounts share one.
   * The desk has no such rule: three traders at one firm may share an address, and some
   * clients give none. Since a client signs in with six digits, the address Supabase holds
   * is doing no work at sign-in and does not need to be the one a person would write to.
   *
   * So the typed address is kept as the DESK's address on the login row, where duplicates
   * and blanks are both fine, and the account identity is dealt with separately below.
   *
   * Confirmed on creation, deliberately: the confirmation mail exists to prove whoever
   * typed the address can read it, and here an admin typed it with the client often
   * standing in front of them. It would only be a link to chase before they could use a
   * password the desk had already handed over.
   */
  const makeUser = (addr) => db.auth.admin.createUser({
    email: addr,
    password: tempPassword,
    email_confirm: true,
    user_metadata: { full_name: fullName || undefined, whatsapp: whatsapp || undefined },
  });

  const taken = (e) => /already|exists|registered|duplicate/i.test(e?.message ?? "");
  const fallbackAddress = syntheticEmailFor(loginId);
  const shareNote = [];

  let made = null;
  let createError = null;

  if (email) {
    ({ data: made, error: createError } = await makeUser(email));
    /*
     * The address is in use, so this account takes an unreachable one of its own and the
     * typed address becomes the desk's address instead.
     *
     * This is not a workaround, it is the behaviour asked for: one address covering several
     * clients. It is said out loud in the reply rather than done quietly, because an admin
     * who believes they have just attached a second account to a live mailbox should be
     * corrected.
     */
    if (createError && taken(createError)) {
      shareNote.push(
        `${email} is already on another account, so this one signs in on its number alone. ` +
        "The address is kept as the desk's address for them.",
      );
      ({ data: made, error: createError } = await makeUser(fallbackAddress));
    }
  } else {
    ({ data: made, error: createError } = await makeUser(fallbackAddress));
  }

  if (createError || !made?.user) {
    return json(response, 500, { error: "Could not create that account." });
  }

  const userId = made.user.id;

  const { error: insertError } = await db.from("client_logins").insert({
    user_id: userId,
    login_id: loginId,
    // Null where none was given. A column that holds "" for "none" is one every reader has
    // to remember to treat as empty, and one of them eventually forgets.
    recovery_email: email || null,
    must_change_password: true,
    created_by: admin.id,
  });

  if (insertError) {
    /*
     * Undo the account rather than leave it stranded.
     *
     * It is seconds old, has never been signed into, and holds nothing. The alternative is
     * a row in the accounts list with a password only this server ever knew.
     */
    await db.auth.admin.deleteUser(userId).catch(() => {});
    return json(response, 500, { error: "Could not save that login, so the account was not created. Try again." });
  }

  /*
   * Below here, nothing is worth failing the whole thing over.
   *
   * The account exists and the login works. A name that did not save is fixed on the
   * Customers tab in ten seconds; an account that was refused because its firm name would
   * not write is a client left standing at the desk.
   */
  const notes = [...shareNote];

  const { error: crmError } = await db.from("customers").upsert(
    {
      user_id: userId,
      full_name: fullName || null,
      firm: firm || null,
      whatsapp: whatsapp || null,
      stage: "new",
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (crmError) notes.push("Their name and firm could not be saved — add them on the Customers tab.");

  if (grantAccess) {
    const { error: subError } = await db.from("subscriptions").upsert(
      {
        user_id: userId,
        status: "active",
        // Open-ended on purpose: null means "does not expire" to every reader of this column.
        current_period_end: null,
        trial_started_at: null,
        cancel_at_period_end: false,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" },
    );
    if (subError) notes.push("Access could not be granted — set it on the Customers tab.");
  }

  /*
   * Shown once and stored nowhere, exactly as the Issue button does. Supabase keeps a hash;
   * this plain text exists in this reply and in no other place.
   */
  return json(response, 200, {
    ok: true,
    userId,
    loginId,
    tempPassword,
    // What a person would write to, or nothing. Never the synthetic address.
    email: email || null,
    fullName,
    granted: grantAccess,
    notes,
  });
}
