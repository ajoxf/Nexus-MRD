-- Undo 0017.
--
-- Puts back the broad default grants. Row level security still stands behind them, so this
-- is not immediately an exposure — but it is the state 0017 existed to leave behind, so
-- only run it to get back to a known position before re-applying.

begin;

grant select, insert, update, delete on table public.client_logins to anon, authenticated;
grant select, insert, update, delete on table public.client_recovery_codes to anon, authenticated;

commit;
