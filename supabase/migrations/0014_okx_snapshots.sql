-- 0014 — OKX margin snapshots
--
-- WHY A TABLE AT ALL
-- Orient states Total IM on every daily statement, so its margin history reconstructs from
-- files. OKX does not: initial margin is a LIVE figure, visible on screen and over the API
-- but absent from every export — the monthly Account Statement is a balance snapshot and
-- carries no margin at all. So OKX's margin history has to be recorded as it happens or it
-- does not exist. Nothing here can be backfilled, and the series begins the day it starts.
--
-- WHAT IS KEPT
-- OKX's own figures, as returned, converted to numbers and nothing else. Unutilized margin
-- is NOT stored: it is (adj_eq - imr) / adj_eq, and a derived column that can drift out of
-- step with the two it is derived from is worth less than the arithmetic.
--
-- ONE ROW PER SNAPSHOT, NOT PER DAY
-- The figure that matters on a bad day is the worst one, not whichever the cron happened to
-- catch at midnight. Keeping each snapshot lets the day report its low as well as its close;
-- collapsing to one row a day would quietly discard exactly the reading somebody went
-- looking for. The volume is a handful of rows a day.
--
-- Additive: a new table, nothing else touched. Rollback: 0014_okx_snapshots_rollback.sql.

begin;

create table if not exists public.okx_snapshots (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,

  -- When this reading was taken by us, and OKX's own "last updated" for the state it
  -- describes. u_time is the one that identifies the STATE: two calls a minute apart with
  -- nothing traded in between are one snapshot, and the index below says so.
  taken_at    timestamptz not null default now(),
  u_time      timestamptz,

  -- OKX's figures. All USD; adj_eq and imr/mmr are account level, not per position.
  total_eq    numeric,   -- total equity in USD, every asset
  adj_eq      numeric,   -- adjusted equity: what margin is actually measured against
  imr         numeric,   -- initial margin requirement
  mmr         numeric,   -- maintenance margin requirement — distance to liquidation, NOT free margin
  mgn_ratio   numeric,   -- OKX's own margin ratio, kept as stated rather than recomputed
  ord_froz    numeric,   -- margin frozen against pending orders

  -- "api" (OKX's own), "manual" (typed off the OKX screen), "estimated" (reconstructed from
  -- fills and configured leverage). Shown on every row: an estimate must never be able to
  -- pass for OKX's own figure, and under multi-currency margin the estimate overstates IM.
  source      text not null default 'api' check (source in ('api', 'manual', 'estimated')),

  -- Exactly what OKX returned. Kept because a field we do not read today may be the one
  -- needed to answer a question later, and the call cannot be made again for a past moment.
  raw         jsonb,

  created_at  timestamptz not null default now()
);

-- The same OKX state recorded twice is one snapshot, so a retried cron run — or a "Record
-- now" pressed beside it — adds nothing rather than a duplicate row.
--
-- NOT a partial index, though "where u_time is not null" reads like the obvious way to let
-- hand-typed rows through. Two reasons. Postgres treats nulls as distinct, so a plain unique
-- index already permits any number of manual rows carrying no u_time — the predicate buys
-- nothing. And ON CONFLICT can only infer a PARTIAL index when the statement repeats its
-- predicate, which PostgREST has no way to send: the upsert in api/cron/okx-snapshot.js
-- would have failed every run with "no unique or exclusion constraint matching".
create unique index if not exists okx_snapshots_state
  on public.okx_snapshots (user_id, u_time);

create index if not exists okx_snapshots_user_time
  on public.okx_snapshots (user_id, taken_at desc);

-- Each trader reads and writes only their own. The cron writes with the service role, which
-- bypasses this entirely; the insert policy is for a snapshot typed in by hand.
alter table public.okx_snapshots enable row level security;

drop policy if exists "own okx snapshots: read" on public.okx_snapshots;
create policy "own okx snapshots: read" on public.okx_snapshots
  for select using (auth.uid() = user_id);

drop policy if exists "own okx snapshots: add" on public.okx_snapshots;
create policy "own okx snapshots: add" on public.okx_snapshots
  for insert with check (auth.uid() = user_id);

drop policy if exists "own okx snapshots: remove" on public.okx_snapshots;
create policy "own okx snapshots: remove" on public.okx_snapshots
  for delete using (auth.uid() = user_id);

comment on table public.okx_snapshots is
  'OKX account-level margin as it stood at a moment. Recorded, never reconstructed: OKX does not publish past initial margin, so a gap here is a gap for good.';

commit;
