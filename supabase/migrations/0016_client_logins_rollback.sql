-- Undo 0016.
--
-- Drops every login id. Nobody loses access: the accounts themselves are untouched and
-- still sign in with the email address they always had, which is precisely why the id was
-- kept beside the address rather than replacing it.
--
-- The sequence goes with it, so ids issued after a re-apply would start again at 100001 and
-- collide with ids clients already hold. Re-apply only on a desk with no live logins, or
-- set the sequence past the highest id ever issued first.

begin;

drop table if exists public.client_recovery_codes;
drop function if exists public.next_login_id();
drop policy if exists "own login: read" on public.client_logins;
drop table if exists public.client_logins;
drop sequence if exists public.login_id_seq;

commit;
