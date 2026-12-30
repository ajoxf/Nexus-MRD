import { createClient } from "@supabase/supabase-js";

const URL = import.meta.env.VITE_SUPABASE_URL;
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;

// persistSession keeps you signed in across page reloads; without it every
// refresh would drop you back at the sign-in screen.
/*
 * /demo: an invented account, generated in the browser (src/lib/demo.js). It never talks to the
 * database — no client is created — and keeps its data under its own keys in this browser, so a
 * visitor to the demo can neither see nor touch a real account, and a trader who opens the demo
 * on their own machine keeps their own browser data apart from it.
 */
export const isDemo = typeof window !== "undefined" && /^\/demo(\/|$)/.test(window.location.pathname);

export const supabase = URL && KEY && !isDemo
  ? createClient(URL, KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } })
  : null;
export const isRemote = !!supabase;

const CHUNK = 500;

// ---------- Supabase (database) ----------
// Each trader signs in and sees only their own rows. The queries below don't
// filter by user: the database's row-level security does that, so a mistake
// here can't widen what someone can reach.

// The signed-in account's id, needed where a row has to name its owner.
const myId = async () => {
  const { data, error } = await supabase.auth.getUser();
  if (error) throw error;
  if (!data?.user) throw new Error("You've been signed out. Please sign in again.");
  return data.user.id;
};


// The statements table not existing yet (migration 0013 not run) is a setup step, not a fault.
const noTable = (error) => {
  const e = new Error(error.message);
  if (error.code === "42P01" || error.code === "PGRST205" || /could not find the table|does not exist/i.test(error.message || "")) e.code = "NO_TABLE";
  return e;
};

const remote = {
  /*
   * This account's subscription, or null if it has none.
   *
   * Readable only by its owner and writable only by the server — both enforced in Postgres
   * rather than here, so editing the client cannot grant anybody anything. A missing row is
   * a real answer ("nothing on this account"), not an error.
   */
  async loadSubscription() {
    const { data, error } = await supabase
      .from("subscriptions")
      .select("status, current_period_end, trial_started_at, cancel_at_period_end, provider")
      .maybeSingle();
    if (error) throw error;
    return data ?? null;
  },
  /*
   * Is the signed-in account an operator?
   *
   * Reads the caller's own row and nobody else's — the policy on that table allows exactly
   * that. This decides whether to SHOW the admin screens; every admin endpoint checks the
   * same table again on the server, so a client that lies about this gets a locked door
   * rather than a key.
   */
  async isAdmin() {
    const { data, error } = await supabase.from("admins").select("user_id").maybeSingle();
    if (error) return false;
    return !!data;
  },
  async getUser() {
    const { data } = await supabase.auth.getSession();
    const u = data?.session?.user;
    return u ? { id: u.id, email: u.email } : null;
  },
  async loadSettings() {
    const { data, error } = await supabase.from("settings").select("data").maybeSingle();
    if (error) throw error;
    return data?.data ?? null;
  },
  async saveSettings(obj) {
    const { error } = await supabase.from("settings").upsert({ user_id: await myId(), data: obj, updated_at: new Date().toISOString() });
    if (error) throw error;
  },
  async loadFills() {
    const all = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase.from("fills").select("*").order("ts").range(from, from + 999);
      if (error) throw error;
      all.push(...data);
      if (data.length < 1000) break;
    }
    return all;
  },
  /*
   * Store fills, and let a re-import repair what an older one could not read.
   *
   * Returns { added, updated }: new fills stored, and existing fills refreshed.
   *
   * The second half matters more than it looks. A file imported before the app learned to
   * recover MT5 position tickets produced rows with no ticket, and re-importing it skipped
   * every row as a duplicate — so the fix could never reach anybody who had already
   * uploaded. The only way out was to delete a season's trading and start again, which is
   * not a thing to ask of somebody reconciling against a statement.
   *
   * So a row carrying information the stored one lacks is written over it. Same file, same
   * broker, same fill id, read better — the update is the same trade with more known about
   * it, never a different trade. Rows that add nothing new are still skipped, so the count
   * of genuinely new fills stays honest.
   */
  async addFills(rows) {
    const uid = await myId();
    const owned = rows.map((r) => ({ ...r, user_id: uid }));
    let added = 0;

    for (let i = 0; i < owned.length; i += CHUNK) {
      const { data, error } = await supabase
        .from("fills")
        .upsert(owned.slice(i, i + CHUNK), { onConflict: "user_id,broker,ref", ignoreDuplicates: true })
        .select("id");
      if (error) throw error;
      added += data.length;
    }

    /*
     * Only rows that now carry a position ticket, and only when the file has more of them
     * than landed as new fills — i.e. some of them were skipped as duplicates.
     */
    const ticketed = owned.filter((r) => r.position);
    if (!ticketed.length) return { added, updated: 0 };

    let updated = 0;
    for (let i = 0; i < ticketed.length; i += CHUNK) {
      const { data, error } = await supabase
        .from("fills")
        .upsert(ticketed.slice(i, i + CHUNK), { onConflict: "user_id,broker,ref" })
        .select("id");
      // Never fatal: the fills are stored either way, and a ticket that did not take is a
      // re-import away rather than a reason to fail an import that otherwise worked.
      if (error) { console.error("[fills] could not refresh existing rows:", error.message); break; }
      updated += data.length;
    }
    // The rows that were new were refreshed too; only the repairs are worth reporting.
    return { added, updated: Math.max(0, updated - added) };
  },
  /*
   * Broker statements the trader has opened: the CSV files' text, one row per zip, unique by
   * the zip's checksum (supabase/migrations/0013_statements.sql). Saving the same zip twice,
   * from any device, keeps one. A database without the table yet says so with code NO_TABLE,
   * so the page can tell the trader rather than fail quietly.
   */
  async loadStatements() {
    const { data, error } = await supabase.from("statements").select("checksum, zip_name, statement_date, account, files").order("statement_date", { ascending: false });
    if (error) throw noTable(error);
    return data || [];
  },
  async saveStatements(rows) {
    if (!rows.length) return 0;
    const uid = await myId();
    const { data, error } = await supabase.from("statements")
      .upsert(rows.map((r) => ({ ...r, user_id: uid })), { onConflict: "user_id,checksum", ignoreDuplicates: true })
      .select("checksum");
    if (error) throw noTable(error);
    return (data || []).length;
  },
  /*
   * MT5 history reports (supabase/migrations/0015_mt5_reports.sql).
   *
   * The SHEET is what is kept, not this week's reading of it: spread pairing is worked out
   * from the cells on every visit, so a better reader later applies to reports already
   * uploaded. NO_TABLE where the migration has not been applied, as the statements do.
   */
  /*
   * The login id this account signs in with, read by the account itself.
   *
   * Row level security allows exactly one row here — your own. There is no policy for
   * reading anybody else's, because ids are sequential and one readable row belonging to
   * another account is a list of every account that exists.
   *
   * Null where the desk has not issued one, which is every account until it has.
   */
  async loadMyLogin() {
    const { data, error } = await supabase
      .from("client_logins")
      .select("login_id, status, must_change_password, last_sign_in_at")
      .maybeSingle();
    if (error) { if (noTable(error).code === "NO_TABLE") return null; throw error; }
    return data || null;
  },
  async loadMt5Reports() {
    const { data, error } = await supabase.from("mt5_reports")
      .select("checksum, file_name, account, broker, currency, leverage, period_from, period_to, balance, credit, equity, sheet")
      .order("period_to", { ascending: false });
    if (error) throw noTable(error);
    return data || [];
  },
  async saveMt5Reports(rows) {
    if (!rows.length) return 0;
    const uid = await myId();
    const { data, error } = await supabase.from("mt5_reports")
      .upsert(rows.map((r) => ({ ...r, user_id: uid })), { onConflict: "user_id,checksum", ignoreDuplicates: true })
      .select("checksum");
    if (error) throw noTable(error);
    return (data || []).length;
  },
  async deleteMt5Report(checksum) {
    const { error } = await supabase.from("mt5_reports").delete().eq("checksum", checksum);
    if (error) throw noTable(error);
  },
  async deleteStatement(checksum) {
    const { error } = await supabase.from("statements").delete().eq("checksum", checksum);
    if (error) throw noTable(error);
  },
  async deleteFill(id) {
    const { error } = await supabase.from("fills").delete().eq("id", id);
    if (error) throw error;
  },
  async deleteAllFills() {
    const { error } = await supabase.from("fills").delete().eq("user_id", await myId());
    if (error) throw error;
  },
  async deleteBrokerFills(broker) {
    const { error } = await supabase.from("fills").delete().eq("user_id", await myId()).eq("broker", broker);
    if (error) throw error;
  },
};

// ---------- Signing in and out ----------
// Nexus keeps its own accounts now. Signing up, signing in, resetting a password and
// holding a subscription all happen here — NordStar Pro is no longer in the path.
export const auth = isRemote
  ? {
      enabled: true,
      async signIn(email, password) {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (error) throw error;
      },
      /*
       * Sign in with the six-digit id the desk issued.
       *
       * The resolution from id to account happens on the server, because the account's email
       * is the client's real one — used for their receipts and handed to Stripe — and a
       * public lookup from "100001" to an address is a list of every client's email for
       * anybody who counts upwards. What comes back is a session and nothing else.
       *
       * The email door above is untouched and still works. Both are open while the desk
       * moves people across, so nobody is locked out of a live book mid-transition.
       */
      async signInWithId(loginId, password) {
        const r = await fetch("/api/signin", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ loginId, password }),
        });
        const body = await r.json().catch(() => ({}));
        if (!r.ok || !body?.session) {
          const e = new Error(body?.error || "That did not work.");
          e.code = r.status === 429 ? "LOCKED" : "REFUSED";
          throw e;
        }
        const { error } = await supabase.auth.setSession(body.session);
        if (error) throw error;
        return { mustChangePassword: Boolean(body.mustChangePassword) };
      },
      async signOut() { await supabase.auth.signOut(); },

      /*
       * The second factor, through Supabase's own MFA.
       *
       * Not built here: an authenticator secret, its QR code, the thirty-second window and
       * the clock skew either side of it are all things Supabase already does correctly, and
       * all things that are quietly wrong in a hand-rolled version until the day somebody's
       * phone is a minute fast.
       *
       * What IS ours is recovery codes, which Supabase does not do — see /api/recovery-codes.
       */
      mfa: {
        /** What the current session has actually proved. "aal2" means the code was entered. */
        async level() {
          const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
          return { current: data?.currentLevel ?? null, next: data?.nextLevel ?? null };
        },
        async factors() {
          const { data, error } = await supabase.auth.mfa.listFactors();
          if (error) throw error;
          // Only verified ones count. An enrolment somebody abandoned halfway is not a
          // second factor, and treating it as one locks them out of their own account.
          return (data?.totp ?? []).filter((f) => f.status === "verified");
        },
        async enrol() {
          const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp" });
          if (error) throw error;
          return { id: data.id, qr: data.totp?.qr_code, secret: data.totp?.secret, uri: data.totp?.uri };
        },
        /** Finishes an enrolment, or clears a sign-in challenge. The same two calls either way. */
        async verify(factorId, code) {
          const { data: ch, error: chError } = await supabase.auth.mfa.challenge({ factorId });
          if (chError) throw chError;
          const { error } = await supabase.auth.mfa.verify({ factorId, challengeId: ch.id, code: String(code).replace(/\s/g, "") });
          if (error) throw error;
        },
        /*
         * Abandoning a half-finished enrolment.
         *
         * An unverified factor left behind makes listFactors report one that cannot be used,
         * and the next enrolment attempt trips over it. Tidying up is part of cancelling.
         */
        async cancelEnrolment(factorId) {
          try { await supabase.auth.mfa.unenroll({ factorId }); } catch { /* nothing to tidy */ }
        },
      },
      /*
       * Change your own password.
       *
       * Supabase checks the session, so this can only ever change the password of whoever is
       * signed in — there is no user id to pass and therefore none to tamper with. The
       * must-change flag is cleared by the server after this succeeds, not here: a browser
       * that could clear it could skip the change.
       */
      async changePassword(password) {
        const { error } = await supabase.auth.updateUser({ password });
        if (error) throw error;
        const r = await fetch("/api/password-changed", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(await (async () => { const t = await this.accessToken(); return t ? { Authorization: `Bearer ${t}` } : {}; })()),
          },
        });
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          throw new Error(body.error || "Your password was changed but the account was not updated. Sign in again.");
        }
      },
      /*
       * Sign up, carrying the details they gave with them.
       *
       * They travel as user metadata because at this moment there is no session to
       * authenticate — the account is not confirmed and nobody is signed in. /api/profile
       * copies them into the CRM table on the first authenticated load, which is the only
       * thing that can write there.
       *
       * Metadata is user-writable, so it is trusted for a name and a number — theirs to
       * state — and for nothing else. It grants no access and decides nothing.
       */
      async signUp(email, password, details = {}) {
        const { error } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: {
            // Back to this site after confirming, where the gate decides what they hold.
            emailRedirectTo: window.location.origin,
            data: {
              first_name: (details.firstName ?? "").trim() || undefined,
              last_name: (details.lastName ?? "").trim() || undefined,
              whatsapp: (details.whatsapp ?? "").trim() || undefined,
            },
          },
        });
        if (error) throw error;
      },
      /*
       * Push the signed-in account's details into the CRM table.
       *
       * Fire and forget from the caller's point of view: a name that failed to sync is a
       * thing to fix later, never a reason to keep somebody out of their own book.
       */
      async syncProfile(body = {}) {
        const token = await this.accessToken();
        if (!token) return null;
        const r = await fetch("/api/profile", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "Could not save your details.");
        return r.json();
      },
      async signInWithGoogle() {
        const { error } = await supabase.auth.signInWithOAuth({
          provider: "google",
          options: { redirectTo: window.location.origin },
        });
        if (error) throw error;
      },
      /*
       * The current session's access token, for calls to our own endpoints.
       *
       * Sent as a bearer token so a serverless function can ask Supabase who this is
       * before it writes anything. Nothing here is trusted on the client's word: the
       * subscription row is not writable from the browser at all.
       */
      async accessToken() {
        const { data } = await supabase.auth.getSession();
        return data?.session?.access_token ?? null;
      },
      // Sends a link back to this site, where onAuthChange reports "recovery".
      async sendReset(email) {
        const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo: window.location.origin });
        if (error) throw error;
      },
      async setPassword(password) {
        const { error } = await supabase.auth.updateUser({ password });
        if (error) throw error;
      },
      /*
       * Adopt a session handed over by the portal.
       *
       * The portal signs people in and redirects here with the session in the URL
       * fragment — the same shape Supabase's own sign-in redirects use. It has to be
       * claimed explicitly: `detectSessionInUrl` only reads the fragment under the
       * implicit flow, and this client is on the default PKCE flow, which looks for a
       * `code` in the query string instead. Measured, not assumed — without this the
       * handoff lands on the sign-in page with a perfectly good session in the address
       * bar and no idea what to do with it.
       *
       * Returns true when a session was adopted, so the caller knows to clear the URL.
       */
      async adoptSessionFromUrl() {
        if (typeof window === "undefined") return false;
        const hash = window.location.hash.replace(/^#/, "");
        if (!hash.includes("access_token")) return false;

        const params = new URLSearchParams(hash);
        const access_token = params.get("access_token");
        const refresh_token = params.get("refresh_token");
        if (!access_token || !refresh_token) return false;

        const { error } = await supabase.auth.setSession({ access_token, refresh_token });
        if (error) { console.error("[auth] portal handover refused", error.message); return false; }
        return true;
      },

      // Calls back with the current user (or null) whenever the session changes.
      onAuthChange(cb) {
        const { data } = supabase.auth.onAuthStateChange((event, session) => {
          cb(session?.user ? { id: session.user.id, email: session.user.email } : null, event);
        });
        return () => data.subscription.unsubscribe();
      },
    }
  : {
      enabled: false,
      onAuthChange: () => () => {},
      adoptSessionFromUrl: async () => false,
      accessToken: async () => null,
      syncProfile: async () => null,
      signOut: async () => {},
    };

// ---------- Browser storage (used until a database is connected) ----------
const LS = isDemo ? "nexus-demo:" : "mrt:";
const LS_SETTINGS = `${LS}settings`, LS_FILLS = `${LS}fills`, LS_STATEMENTS = `${LS}statements`;
export const LS_MT5 = `${LS}mt5`;

/*
 * The demo is generated afresh once a day (its dates run up to yesterday), and again whenever the
 * visitor asks for a clean copy. Anything they change in between — a mark, a fill, a limit — is
 * theirs to play with, in this browser only.
 */
const DEMO_VERSION = "1";
const demoReady = !isDemo ? Promise.resolve() : import("./demo.js").then(({ buildDemo }) => {
  const stamp = `${DEMO_VERSION}|${new Date().toDateString()}`;
  try {
    if (localStorage.getItem(`${LS}stamp`) === stamp) return;
    const d = buildDemo(new Date());
    localStorage.setItem(LS_SETTINGS, JSON.stringify(d.settings));
    localStorage.setItem(LS_FILLS, JSON.stringify(d.fills));
    localStorage.setItem(LS_STATEMENTS, JSON.stringify(d.statements));
    localStorage.setItem(`${LS}stamp`, stamp);
  } catch (e) { console.error("[demo] could not set up the demo account", e); }
});
export function resetDemo() {
  for (const k of ["settings", "fills", "statements", "stamp"]) localStorage.removeItem(`${LS}${k}`);
  window.location.reload();
}
const readFills = () => JSON.parse(localStorage.getItem(LS_FILLS) || "[]");
const writeFills = (f) => localStorage.setItem(LS_FILLS, JSON.stringify(f));

const local = {
  /*
   * Browser-storage mode is the demo and the offline fallback. There is no subscription to
   * read and nobody to bill, so it grants an open-ended one rather than locking the desk
   * behind a payment screen that could not be completed anyway.
   */
  async loadSubscription() { return { status: "active", current_period_end: null, trial_started_at: null }; },
  // Nobody to administer in browser-storage mode: there is one account and it is this one.
  async isAdmin() { return false; },
  async getUser() { return isDemo ? { id: "demo", email: "Demo account" } : { id: "local", email: "This browser" }; },
  async loadSettings() { await demoReady; return JSON.parse(localStorage.getItem(LS_SETTINGS) || "null"); },
  async saveSettings(obj) { localStorage.setItem(LS_SETTINGS, JSON.stringify(obj)); },
  async loadFills() { await demoReady; return readFills(); },
  async addFills(rows) {
    const cur = readFills();
    const rk = (f) => `${f.broker || "default"}|${f.ref}`;
    const byKey = new Map(cur.map((f) => [rk(f), f]));
    const fresh = [];
    let updated = 0;
    for (const r of rows) {
      const existing = byKey.get(rk(r));
      if (existing) {
        // Same repair as the database path. Different, not merely missing: a ticket read
        // wrongly by an older import does not look empty, and is exactly what needs fixing.
        if (r.position && existing.position !== r.position) { Object.assign(existing, r); updated += 1; }
        continue;
      }
      const row = { ...r, id: crypto.randomUUID(), created_at: new Date().toISOString() };
      byKey.set(rk(r), row);
      fresh.push(row);
    }
    writeFills([...cur, ...fresh]);
    return { added: fresh.length, updated };
  },
  // Browser-storage mode keeps statements in this browser only, like everything else here.
  async loadStatements() { await demoReady; try { return JSON.parse(localStorage.getItem(LS_STATEMENTS) || "[]"); } catch { return []; } },
  async saveStatements(rows) {
    const cur = await this.loadStatements();
    const have = new Set(cur.map((r) => r.checksum));
    const fresh = rows.filter((r) => !have.has(r.checksum));
    localStorage.setItem(LS_STATEMENTS, JSON.stringify([...cur, ...fresh]));
    return fresh.length;
  },
  /*
   * MT5 reports, in this browser only.
   *
   * A report's sheet is bigger than a statement's CSVs, and localStorage is a few megabytes
   * in total. A save that overflows it throws, and that throw must not look like a parsing
   * failure: it is reported as what it is, so the trader is told their browser is full
   * rather than told their report is broken.
   */
  // Browser-storage mode has one account and nobody to issue it a number.
  async loadMyLogin() { return null; },
  async loadMt5Reports() { await demoReady; try { return JSON.parse(localStorage.getItem(LS_MT5) || "[]"); } catch { return []; } },
  async saveMt5Reports(rows) {
    const cur = await this.loadMt5Reports();
    const have = new Set(cur.map((r) => r.checksum));
    const fresh = rows.filter((r) => !have.has(r.checksum));
    if (!fresh.length) return 0;
    try { localStorage.setItem(LS_MT5, JSON.stringify([...cur, ...fresh])); }
    catch (e) {
      const err = new Error("This browser has no room left to keep that report. Sign in to keep reports in the database instead.");
      err.code = "NO_ROOM";
      throw err;
    }
    return fresh.length;
  },
  async deleteMt5Report(checksum) { localStorage.setItem(LS_MT5, JSON.stringify((await this.loadMt5Reports()).filter((r) => r.checksum !== checksum))); },
  async deleteStatement(checksum) { localStorage.setItem(LS_STATEMENTS, JSON.stringify((await this.loadStatements()).filter((r) => r.checksum !== checksum))); },
  async deleteFill(id) { writeFills(readFills().filter((f) => f.id !== id)); },
  async deleteAllFills() { writeFills([]); },
  async deleteBrokerFills(broker) { writeFills(readFills().filter((f) => (f.broker || "default") !== broker)); },
};

export const db = isRemote ? remote : local;
