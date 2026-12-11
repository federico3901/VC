-- Topline Intake database. Run it in Supabase → SQL Editor (New query → paste → Run).
-- Safe to run more than once: it only creates what is missing and never deletes or changes saved data.

-- ---------------------------------------------------------------------------------------------
-- Company dossiers: one row per company.
create table if not exists public.dossiers (
  id         text primary key,
  data       jsonb not null,
  updated_at timestamptz not null default now()
);

-- Revision number, raised by the database on every change. Saves carry the revision they started
-- from, so a save based on an old copy (an open tab, a teammate, Claude) is merged instead of
-- silently overwriting a newer one.
alter table public.dossiers add column if not exists rev bigint not null default 0;

-- Revisions come from one counter for the whole table, so they only ever grow, even when a company
-- is deleted and created again with the same id. The counter starts above every existing revision.
create sequence if not exists public.dossiers_rev_seq;
select setval('public.dossiers_rev_seq', greatest(
  (select coalesce(max(rev), 0) from public.dossiers),
  (select last_value from public.dossiers_rev_seq),
  1));

create or replace function public.dossiers_bump_rev() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.rev := nextval('public.dossiers_rev_seq');
  new.updated_at := now();
  return new;
end
$$;
drop trigger if exists dossiers_bump_rev on public.dossiers;
create trigger dossiers_bump_rev before insert or update on public.dossiers
  for each row execute function public.dossiers_bump_rev();

-- ---------------------------------------------------------------------------------------------
-- Team accounts (Settings → Team). Passwords are stored as scrypt hashes, never in clear.
create table if not exists public.app_users (
  id                   text primary key,
  username             text not null unique,
  display_name         text not null default '',
  email                text not null default '',
  role                 text not null default 'member' check (role in ('admin', 'member')),
  password_hash        text not null,
  session_version      integer not null default 1,
  must_change_password boolean not null default false,
  disabled             boolean not null default false,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

-- Never leave the team without an active admin. The app checks this too; the database also covers
-- two admins acting at the same moment. Only enforced for the app's own key: from the Supabase
-- dashboard you can still disable or delete admin rows to get back in (README → Locked out?).
create or replace function public.app_users_keep_admin() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user <> 'service_role' then
    return coalesce(new, old);
  end if;
  if old.role = 'admin' and not old.disabled
     and (tg_op = 'DELETE' or new.role <> 'admin' or new.disabled) then
    perform pg_advisory_xact_lock(hashtext('public.app_users admins'));
    if not exists (select 1 from public.app_users
                   where role = 'admin' and not disabled and id <> old.id) then
      raise exception 'last active admin' using hint = 'Make someone else admin first.';
    end if;
  end if;
  return coalesce(new, old);
end
$$;
drop trigger if exists app_users_keep_admin on public.app_users;
create trigger app_users_keep_admin before update or delete on public.app_users
  for each row execute function public.app_users_keep_admin();

-- App settings edited from Settings (e.g. the Notion connection; secrets are stored encrypted).
create table if not exists public.app_settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

-- AI connections (Settings → Connections): apps such as Claude that registered with the app,
-- the access each person granted them, and their sign-in tokens (stored as hashes).
create table if not exists public.ai_clients (
  client_id          text primary key,
  client_name        text not null default '',
  redirect_uris      jsonb not null,
  secret_hash        text,
  created_at         timestamptz not null default now()
);

create table if not exists public.ai_connections (
  id           text primary key,
  client_id    text not null,
  client_name  text not null default '',
  user_id      text not null,
  scope        text not null default 'read' check (scope in ('read', 'write')),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

create table if not exists public.ai_tokens (
  token_hash    text primary key,
  kind          text not null check (kind in ('code', 'access', 'refresh')),
  connection_id text not null,
  expires_at    timestamptz not null,
  used_at       timestamptz,
  data          jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now()
);
create index if not exists ai_tokens_connection on public.ai_tokens (connection_id);

-- What changed, who did it and through what (e.g. "Claude"): Settings → Activity.
create table if not exists public.audit_log (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  actor_type text not null,
  actor_id   text not null default '',
  actor_name text not null default '',
  via        text not null default '',
  action     text not null,
  dossier_id text,
  summary    text not null default '',
  changes    jsonb
);
create index if not exists audit_log_at on public.audit_log (at desc);
create index if not exists audit_log_dossier on public.audit_log (dossier_id, at desc);

-- ---------------------------------------------------------------------------------------------
-- Row Level Security on with no policies: the browser can never read or write these tables
-- directly. Only the app's server (with the secret / service_role key) can, after sign-in.
alter table public.dossiers       enable row level security;
alter table public.app_users      enable row level security;
alter table public.app_settings   enable row level security;
alter table public.ai_clients     enable row level security;
alter table public.ai_connections enable row level security;
alter table public.ai_tokens      enable row level security;
alter table public.audit_log      enable row level security;

grant select, insert, update, delete on
  public.dossiers, public.app_users, public.app_settings, public.ai_clients,
  public.ai_connections, public.ai_tokens, public.audit_log
  to service_role;
grant usage, select on sequence public.audit_log_id_seq, public.dossiers_rev_seq to service_role;

-- Version of this file, so the app can tell when it should be run again (Settings → Database).
create or replace function public.topline_schema_version() returns integer
  language sql immutable as $$ select 3 $$;
grant execute on function public.topline_schema_version() to service_role;

-- Make the new tables visible to the API straight away.
notify pgrst, 'reload schema';
