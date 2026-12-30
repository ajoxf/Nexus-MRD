-- 0015 — Keep the MT5 history reports a trader uploads
--
-- An MT5 "Trade History Report" is a spreadsheet of a printed page, and the only thing in it
-- that says which trades were spreads is the Comment on each opening order. So the SHEET is
-- what gets kept — the cells, exactly as the workbook reader handed them over — rather than
-- this week's reading of it. A better reader later applies to every report already uploaded,
-- and a pairing we get wrong today can be re-read tomorrow without asking the trader to find
-- the file again.
--
-- One row per upload, unique by checksum, so the same file dropped twice is one report.
--
-- Additive: a new table, nothing else touched. The Orient statements in public.statements and
-- the OKX snapshots in public.okx_snapshots are not read, written or altered by this.
-- Rollback: 0015_mt5_reports_rollback.sql.

begin;

create table if not exists public.mt5_reports (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  -- SHA-256 of the workbook exactly as MT5 wrote it. The same export opened on two devices
  -- is one report: the unique key below is what makes that so.
  checksum      text not null,
  file_name     text not null,
  -- Read out of the report's own header, for listing without re-parsing the sheet.
  account       text,
  broker        text,
  currency      text,
  -- What the report PRINTS. Never what margin is worked out at: the trader sets that, and on
  -- this desk the two disagree — the report prints 1:500 and margin is held at 100x.
  leverage      integer,
  period_from   date,
  period_to     date,
  -- The balance block as the report states it. `credit` is the broker's facility, counted
  -- inside `equity` by MT5 — so equity minus credit is the trader's own funds, and on the
  -- December report that is negative while equity is not.
  balance       numeric,
  credit        numeric,
  equity        numeric,
  -- The sheet: [[cell, cell, …], …]. The source of truth; everything else here is derived
  -- from it and can be derived again.
  sheet         jsonb not null,
  created_at    timestamptz not null default now(),
  unique (user_id, checksum)
);

create index if not exists mt5_reports_user_period on public.mt5_reports (user_id, period_to desc);

-- Each trader reads, adds and deletes only their own. No update: a report is what MT5
-- exported, and a corrected one arrives as a different file with a different checksum.
alter table public.mt5_reports enable row level security;

drop policy if exists "own mt5 reports: read" on public.mt5_reports;
create policy "own mt5 reports: read" on public.mt5_reports
  for select using (auth.uid() = user_id);

drop policy if exists "own mt5 reports: add" on public.mt5_reports;
create policy "own mt5 reports: add" on public.mt5_reports
  for insert with check (auth.uid() = user_id);

drop policy if exists "own mt5 reports: delete" on public.mt5_reports;
create policy "own mt5 reports: delete" on public.mt5_reports
  for delete using (auth.uid() = user_id);

comment on table public.mt5_reports is
  'MT5 Trade History Reports a trader has uploaded: the sheet itself, one row per file (unique by checksum). Spread pairing is read from the sheet on each visit, never stored.';

comment on column public.mt5_reports.leverage is
  'The leverage PRINTED on the report. Margin is worked out at the leverage the trader sets, which may differ.';

commit;
