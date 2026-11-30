-- Trackman Insights: Supabase schema.
-- Run once in the Supabase SQL editor (safe to re-run: functions are replaced, tables created if missing).
--
-- Users are identified by username only, with no password. The tables are not reachable
-- with the public (anon) key; all access goes through the functions below, and there is
-- deliberately no function that lists users.
--
-- Every app function takes p_code, the invite code. The app gets it from the invite link
-- (https://<app>/#invite=<code>) and remembers it, so friends never type it. Without the code
-- the anon key can do nothing but call ping(). Caps bound the damage if the link leaks.
--
-- ONE-TIME SETUP (after running this file). The code lives only in the database, never in this
-- public repo:
--
--   insert into public.app_settings (invite_code)
--   values (replace(gen_random_uuid()::text, '-', ''))
--   returning invite_code;
--
-- Then send friends https://<app>/#invite=<that code>.
-- New code (old links and every remembered browser stop working; send the new link):
--   update public.app_settings set invite_code = replace(gen_random_uuid()::text, '-', '');
-- Change a cap:
--   update public.app_settings set max_users = 100;

create table if not exists public.users (
  username   text primary key check (username ~ '^[a-z0-9_-]{1,32}$'),
  filters    jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.shots (
  username      text not null references public.users on delete cascade,
  id            text not null,
  activity_id   text not null,
  activity_time text not null,
  kind          text not null,
  shot_index    integer not null,
  club          text not null,
  shot_time     text,
  shot_result   text not null default '',
  v             jsonb not null,
  primary key (username, id)
);

create index if not exists shots_username_activity_idx on public.shots (username, activity_id);

-- One row. No row means the app is not set up yet and every call is refused.
create table if not exists public.app_settings (
  id                 boolean primary key default true check (id),
  invite_code        text not null check (length(invite_code) >= 16),
  max_users          integer not null default 75,
  max_shots_per_user integer not null default 15000,
  max_shots_total    integer not null default 400000
);

-- Lock the tables: RLS on with no policies, and no direct grants to API roles.
alter table public.users enable row level security;
alter table public.shots enable row level security;
alter table public.app_settings enable row level security;
revoke all on public.users, public.shots, public.app_settings from anon, authenticated;

-- Earlier versions of the functions had no p_code. Postgres treats a new argument list as a new
-- function, so drop the old ones or they would stay callable without the code.
drop function if exists public.user_exists(text);
drop function if exists public.create_user(text);
drop function if exists public.get_user_data(text);
drop function if exists public.replace_shots(text, jsonb);
drop function if exists public.delete_session(text, text);
drop function if exists public.clear_shots(text);
drop function if exists public.save_filters(text, jsonb);

-- Raises SV401 for a wrong or missing code; the app then asks for the invite link again.
create or replace function public.require_code(p_code text) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if p_code is null or not exists (select 1 from app_settings where invite_code = p_code) then
    raise exception 'This invite link is not valid. Ask for a new one.' using errcode = 'SV401';
  end if;
end $$;

-- Raises if the user does not exist, so a typo never silently writes to a new user.
create or replace function public.require_user(p_username text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from users where username = p_username) then
    raise exception 'Unknown user "%"', p_username using errcode = 'P0002';
  end if;
end $$;

-- Keep-alive for the daily workflow: touches the database, needs no code, returns nothing useful.
create or replace function public.ping() returns boolean
language sql stable security definer set search_path = public as $$
  select true
$$;

create or replace function public.user_exists(p_code text, p_username text) returns boolean
language plpgsql stable security definer set search_path = public as $$
begin
  perform require_code(p_code);
  return exists (select 1 from users where username = p_username);
end $$;

create or replace function public.create_user(p_code text, p_username text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_code(p_code);
  -- Serialize sign-ups so two at once can't both slip under the cap.
  lock table users in share row exclusive mode;
  if exists (select 1 from users where username = p_username) then
    return;
  end if;
  if (select count(*) from users) >= (select max_users from app_settings) then
    raise exception 'The app is full: no more users can be created. Ask the owner.' using errcode = 'SV429';
  end if;
  insert into users (username) values (p_username);
end $$;

-- Everything the app needs on load: { filters, shots: [...] }, or null for an unknown user.
create or replace function public.get_user_data(p_code text, p_username text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform require_code(p_code);
  return (
    select jsonb_build_object(
      'filters', u.filters,
      'shots', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', s.id, 'activityId', s.activity_id, 'activityTime', s.activity_time, 'kind', s.kind,
          'shotIndex', s.shot_index, 'club', s.club, 'shotTime', s.shot_time,
          'shotResult', s.shot_result, 'v', s.v))
        from shots s where s.username = u.username
      ), '[]'::jsonb))
    from users u where u.username = p_username
  );
end $$;

-- Replaces all of a user's shots in one transaction (the client merges and de-duplicates first).
-- Rejects the whole import if it breaks a cap; nothing is written then.
create or replace function public.replace_shots(p_code text, p_username text, p_shots jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  cfg   app_settings;
  n     integer;
  other bigint;
begin
  perform require_code(p_code);
  perform require_user(p_username);
  select * into cfg from app_settings;

  if jsonb_typeof(p_shots) is distinct from 'array' then
    raise exception 'Shots must be a list.' using errcode = '22023';
  end if;
  n := jsonb_array_length(p_shots);
  if n > cfg.max_shots_per_user then
    raise exception 'This import would give you % shots; the limit is %.', n, cfg.max_shots_per_user
      using errcode = 'SV413';
  end if;

  -- Serialize imports so two at once can't both slip under the total cap.
  lock table shots in share row exclusive mode;
  select count(*) into other from shots where username <> p_username;
  if other + n > cfg.max_shots_total then
    raise exception 'The app is full: this import would bring it to % shots, the limit is %. Ask the owner.', other + n, cfg.max_shots_total
      using errcode = 'SV413';
  end if;

  if exists (
    select 1 from jsonb_array_elements(p_shots) e
    where jsonb_typeof(e) is distinct from 'object'
       or jsonb_typeof(e->'v') is distinct from 'object'
       or octet_length((e->'v')::text) > 2048
       or length(e->>'id') > 100 or length(e->>'activityId') > 100 or length(e->>'activityTime') > 100
       or length(e->>'kind') > 100 or length(e->>'club') > 100 or length(e->>'shotTime') > 100
       or length(e->>'shotResult') > 100
  ) then
    raise exception 'This import contains a shot that is too large.' using errcode = 'SV413';
  end if;

  delete from shots where username = p_username;
  insert into shots (username, id, activity_id, activity_time, kind, shot_index, club, shot_time, shot_result, v)
  select p_username, x.id, x."activityId", x."activityTime", x.kind, x."shotIndex", x.club, x."shotTime",
         coalesce(x."shotResult", ''), x.v
  from jsonb_to_recordset(p_shots) as x(
    id text, "activityId" text, "activityTime" text, kind text, "shotIndex" integer,
    club text, "shotTime" text, "shotResult" text, v jsonb);
end $$;

create or replace function public.delete_session(p_code text, p_username text, p_activity_id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_code(p_code);
  perform require_user(p_username);
  delete from shots where username = p_username and activity_id = p_activity_id;
end $$;

create or replace function public.clear_shots(p_code text, p_username text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_code(p_code);
  perform require_user(p_username);
  delete from shots where username = p_username;
end $$;

create or replace function public.save_filters(p_code text, p_username text, p_filters jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_code(p_code);
  perform require_user(p_username);
  if octet_length(p_filters::text) > 16384 then
    raise exception 'Filters are too large to save.' using errcode = 'SV413';
  end if;
  update users set filters = p_filters where username = p_username;
end $$;

-- Hand-off from the export bookmark to the app. The portal tab can't talk to the app tab directly
-- (the portal's Cross-Origin-Opener-Policy cuts the link), so the bookmark parks the CSV here under
-- a random token and opens the app with that token. The app takes the CSV, imports it as the user
-- who is logged in there, and leaves the result for the bookmark to collect. Rows expire after
-- 15 minutes.
create table if not exists public.imports (
  token      uuid primary key,
  csv        text,
  result     jsonb,
  created_at timestamptz not null default now()
);
alter table public.imports enable row level security;
revoke all on public.imports from anon, authenticated;

-- Bookmark: park a CSV.
create or replace function public.stash_import(p_code text, p_token uuid, p_csv text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_code(p_code);
  if octet_length(p_csv) > 20000000 then
    raise exception 'Too many shots to send at once. Select fewer sessions and send them in turns.' using errcode = 'SV413';
  end if;
  delete from imports where created_at < now() - interval '15 minutes';
  if (select count(*) from imports) >= 10 then
    raise exception 'Too many imports at once. Try again in a few minutes.' using errcode = 'SV429';
  end if;
  insert into imports (token, csv) values (p_token, p_csv);
end $$;

-- App: take the CSV (once). Null while the bookmark is still fetching, or if it was already taken.
create or replace function public.take_import(p_code text, p_token uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  v text;
begin
  perform require_code(p_code);
  select csv into v from imports where token = p_token for update;
  if v is not null then
    update imports set csv = null where token = p_token;
  end if;
  return v;
end $$;

-- App: leave the outcome for the bookmark.
create or replace function public.finish_import(p_code text, p_token uuid, p_result jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_code(p_code);
  if octet_length(p_result::text) > 1000000 then
    raise exception 'Import result is too large.' using errcode = 'SV413';
  end if;
  update imports set result = p_result where token = p_token;
end $$;

-- Bookmark: collect the outcome (once). Null until the app has finished.
create or replace function public.import_result(p_code text, p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v jsonb;
begin
  perform require_code(p_code);
  delete from imports where token = p_token and result is not null returning result into v;
  return v;
end $$;

-- Only the app-facing functions are callable through the API; the require_* helpers are internal.
revoke execute on function public.require_code(text), public.require_user(text) from public, anon, authenticated;
-- Explicit grants, so this works even when the project doesn't auto-grant API access.
grant usage on schema public to anon;
grant execute on function
  public.ping(),
  public.user_exists(text, text),
  public.create_user(text, text),
  public.get_user_data(text, text),
  public.replace_shots(text, text, jsonb),
  public.delete_session(text, text, text),
  public.clear_shots(text, text),
  public.save_filters(text, text, jsonb),
  public.stash_import(text, uuid, text),
  public.take_import(text, uuid),
  public.finish_import(text, uuid, jsonb),
  public.import_result(text, uuid)
to anon;
