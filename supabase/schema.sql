-- Shot Visualizer: Supabase schema.
-- Run once in the Supabase SQL editor (safe to re-run: functions are replaced, tables created if missing).
--
-- Users are identified by username only, with no password. The tables are not reachable
-- with the public (anon) key; all access goes through the functions below, and there is
-- deliberately no function that lists users.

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

-- Lock the tables: RLS on with no policies, and no direct grants to API roles.
alter table public.users enable row level security;
alter table public.shots enable row level security;
revoke all on public.users, public.shots from anon, authenticated;

-- Raises if the user does not exist, so a typo never silently writes to a new user.
create or replace function public.require_user(p_username text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from users where username = p_username) then
    raise exception 'Unknown user "%"', p_username using errcode = 'P0002';
  end if;
end $$;

create or replace function public.user_exists(p_username text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from users where username = p_username)
$$;

create or replace function public.create_user(p_username text) returns void
language sql security definer set search_path = public as $$
  insert into users (username) values (p_username) on conflict do nothing
$$;

-- Everything the app needs on load: { filters, shots: [...] }, or null for an unknown user.
create or replace function public.get_user_data(p_username text) returns jsonb
language sql stable security definer set search_path = public as $$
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
$$;

-- Replaces all of a user's shots in one transaction (the client merges and de-duplicates first).
create or replace function public.replace_shots(p_username text, p_shots jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_user(p_username);
  delete from shots where username = p_username;
  insert into shots (username, id, activity_id, activity_time, kind, shot_index, club, shot_time, shot_result, v)
  select p_username, x.id, x."activityId", x."activityTime", x.kind, x."shotIndex", x.club, x."shotTime",
         coalesce(x."shotResult", ''), x.v
  from jsonb_to_recordset(p_shots) as x(
    id text, "activityId" text, "activityTime" text, kind text, "shotIndex" integer,
    club text, "shotTime" text, "shotResult" text, v jsonb);
end $$;

create or replace function public.delete_session(p_username text, p_activity_id text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_user(p_username);
  delete from shots where username = p_username and activity_id = p_activity_id;
end $$;

create or replace function public.clear_shots(p_username text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_user(p_username);
  delete from shots where username = p_username;
end $$;

create or replace function public.save_filters(p_username text, p_filters jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_user(p_username);
  update users set filters = p_filters where username = p_username;
end $$;

-- Only the app-facing functions are callable through the API; require_user is internal.
revoke execute on function public.require_user(text) from public, anon, authenticated;
-- Explicit grants, so this works even when the project doesn't auto-grant API access.
grant usage on schema public to anon;
grant execute on function
  public.user_exists(text),
  public.create_user(text),
  public.get_user_data(text),
  public.replace_shots(text, jsonb),
  public.delete_session(text, text),
  public.clear_shots(text),
  public.save_filters(text, jsonb)
to anon;
