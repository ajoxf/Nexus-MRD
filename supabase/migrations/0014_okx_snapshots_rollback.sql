-- Rollback for 0014.
--
-- This DROPS the recorded OKX margin history, and that history cannot be rebuilt: OKX does
-- not publish past initial margin, so what is dropped here is gone for good. Take a copy
-- first if there is any chance of wanting it back — the Backup panel on the Settings tab,
-- or: select * from public.okx_snapshots;

begin;

drop index if exists public.okx_snapshots_state;
drop index if exists public.okx_snapshots_user_time;
drop table if exists public.okx_snapshots;

commit;
