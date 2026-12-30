-- Undo 0015.
--
-- Drops the table and every report in it. The trader's own MT5 exports are untouched —
-- they are files on their computer — but anything uploaded here is gone, so this is for
-- undoing a bad deploy, not for clearing data.

begin;

drop policy if exists "own mt5 reports: read" on public.mt5_reports;
drop policy if exists "own mt5 reports: add" on public.mt5_reports;
drop policy if exists "own mt5 reports: delete" on public.mt5_reports;

drop table if exists public.mt5_reports;

commit;
