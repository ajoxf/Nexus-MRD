-- 0017 — Take back the grants Supabase hands out by default
--
-- Supabase grants `anon` and `authenticated` full DML on every new table in `public`. Row
-- level security is what actually stops them on the two tables added in 0016 — but a grant
-- held back only by a policy is one accidental permissive policy, or one
-- `disable row level security`, away from being live.
--
-- Removing the grant as well means both have to go wrong, not one.
--
-- Nothing existing is touched: these two tables were created by 0016 and nothing else reads
-- or writes them. Rollback: 0017_lock_down_login_tables_rollback.sql.

begin;

/*
 * Recovery codes: no browser role may touch this at all, not even to read.
 *
 * A client never needs to read them back — they were shown once — and a readable hash is a
 * thing to grind offline at leisure. Issuing and spending both happen on the server with
 * the service role, which is the only code that ever sees this table.
 */
revoke all on table public.client_recovery_codes from anon, authenticated;

revoke all on table public.client_logins from anon, authenticated;

/*
 * One read, for one row.
 *
 * The browser selects the signed-in account's own row to show them their login id, and the
 * policy from 0016 is what limits it to that row. No insert, update or delete for anybody:
 * a client who could update this row could clear their own lockout.
 *
 * `anon` gets nothing — a signed-out visitor has no own row to read.
 */
grant select on table public.client_logins to authenticated;

commit;
