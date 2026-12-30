-- 0016 — Signing in with a number the desk issued
--
-- Clients will sign in with a six-digit login id and a password, not an email address. The
-- account's EMAIL STAYS EXACTLY WHERE IT IS: it is what Stripe is handed as the customer's
-- address at checkout, what a receipt is sent to, what a crypto invoice carries and what a
-- referral records. Rewriting it to an internal alias — the obvious way to let the browser
-- work out who to sign in as — would put that alias in front of a payment processor and
-- send a client's receipts nowhere.
--
-- So a login id is kept BESIDE the address, and the server resolves one to the other. An
-- account whose row here is deleted is exactly where it was before, which is what makes
-- this reversible on a live desk.
--
-- Additive: a new table and a sequence. auth.users is not touched, and neither is any
-- existing table. Rollback: 0016_client_logins_rollback.sql.

begin;

-- Sequential from 100001, never reused. Sequence rather than anything derived from a name:
-- an id that can be guessed from who somebody is halves an attacker's work before they
-- start, and reuse would hand a new client the history of an old one in every log kept.
create sequence if not exists public.login_id_seq as bigint start with 100001 minvalue 100001 no cycle;

create table if not exists public.client_logins (
  user_id               uuid primary key references auth.users (id) on delete cascade,
  login_id              text not null unique check (login_id ~ '^[0-9]{6}$'),
  status                text not null default 'active' check (status in ('active', 'suspended')),
  -- An admin issues the first password, so they know it. Until this is cleared the account
  -- can sign in and do nothing else.
  must_change_password  boolean not null default true,
  -- Not for signing in. Stored so a locked-out client has a route that is not a phone call,
  -- and so the desk can recognise whose account it is looking at.
  recovery_email        text,
  -- Counted here rather than in a server's memory: a lockout that lives in one process is
  -- no lockout at all once there are two of them, and these are serverless functions where
  -- there are always two of them.
  failures              integer not null default 0,
  last_failure_at       timestamptz,
  last_sign_in_at       timestamptz,
  created_at            timestamptz not null default now(),
  created_by            uuid references auth.users (id)
);

create index if not exists client_logins_status on public.client_logins (status);

alter table public.client_logins enable row level security;

/*
 * A client may read their OWN row, and nothing else.
 *
 * There is deliberately no policy for insert, update or delete: issuing a login, clearing a
 * lockout and suspending an account are all the desk's to do, through the admin endpoints,
 * with the service role. A client who could update this row could clear their own lockout.
 *
 * And no policy at all for reading somebody else's: ids are sequential, so one readable row
 * belonging to another account is a list of every account that exists.
 */
drop policy if exists "own login: read" on public.client_logins;
create policy "own login: read" on public.client_logins
  for select using (auth.uid() = user_id);

/*
 * The next id, issued once and never handed out twice.
 *
 * A sequence rather than `max(login_id) + 1`: two admins creating a client at the same
 * moment would both read the same maximum and both try to write it, and the one that lost
 * would fail in front of somebody who had already been told their number. A sequence has no
 * such moment — and it does not go backwards when a login is deleted, so an id is never
 * reused and an old client's history never lands on a new one.
 *
 * SECURITY DEFINER with execute revoked from everybody: the service role calls it from the
 * admin endpoint, and nothing else can draw an id.
 */
create or replace function public.next_login_id()
  returns text language sql security definer set search_path = public as $$
    select lpad(nextval('public.login_id_seq')::text, 6, '0')
  $$;

revoke all on function public.next_login_id() from public;
revoke all on function public.next_login_id() from anon, authenticated;

comment on table public.client_logins is
  'Six-digit login ids for clients. The account''s email is untouched and still used for receipts and Stripe; this is only how they sign in.';

comment on column public.client_logins.recovery_email is
  'Not a login. A route back for a locked-out client, and how the desk recognises the account.';

commit;
