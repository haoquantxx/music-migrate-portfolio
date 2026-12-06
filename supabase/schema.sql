-- Run this in the Supabase SQL Editor (Dashboard → SQL Editor).
-- Safe to run more than once.
--
-- Shared caches (track_match_cache, spotify_quota_states) stay global.
-- They have RLS enabled and no policies, so the browser Data API cannot read them.
-- The Node server reaches them with SUPABASE_SECRET_KEY.
--
-- Playlists, sort results, transfer history, checkpoints, preferences, and
-- connected-service labels are per user. user_id must match auth.uid().
-- OAuth tokens are not columns in this schema. They stay in server memory.

create table if not exists public.track_match_cache (
  cache_key text primary key,
  kind text not null default 'spotify',
  isrc text default '',
  title_norm text default '',
  artist_norm text default '',
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create index if not exists idx_track_match_cache_isrc
  on public.track_match_cache (isrc)
  where isrc <> '';

create index if not exists idx_track_match_cache_updated
  on public.track_match_cache (updated_at desc);

create table if not exists public.transfer_history (
  tx_id text primary key,
  session_id text not null,
  user_id uuid references auth.users (id) on delete cascade,
  destination text not null,
  action text not null,
  playlist_id text,
  playlist_name text not null,
  playlist_url text,
  added_uris jsonb not null default '[]'::jsonb,
  added_count integer not null default 0,
  skipped_existing integer not null default 0,
  rolled_back boolean not null default false,
  created_at timestamptz not null default now()
);

alter table public.transfer_history
  add column if not exists user_id uuid references auth.users (id) on delete cascade;

create index if not exists idx_transfer_history_session
  on public.transfer_history (session_id, created_at desc);

create index if not exists idx_transfer_history_user
  on public.transfer_history (user_id, created_at desc);

create table if not exists public.spotify_quota_states (
  client_id text primary key,
  quota_reset_at bigint not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists public.migration_checkpoints (
  checkpoint_key text primary key,
  session_id text not null,
  user_id uuid references auth.users (id) on delete cascade,
  source text not null,
  playlist_id text not null,
  playlist_title text not null,
  destination text not null,
  matched_tracks jsonb not null default '[]'::jsonb,
  total_tracks integer not null default 0,
  stopped_at integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.migration_checkpoints
  add column if not exists user_id uuid references auth.users (id) on delete cascade;

create index if not exists idx_migration_checkpoints_session
  on public.migration_checkpoints (session_id, updated_at desc);

create index if not exists idx_migration_checkpoints_user
  on public.migration_checkpoints (user_id, updated_at desc);

create table if not exists public.user_playlists (
  id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  source text not null,
  title text not null,
  tracks jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_user_playlists_user
  on public.user_playlists (user_id, updated_at desc);

create table if not exists public.sort_results (
  id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  source text not null default '',
  playlist_id text,
  playlist_title text not null default '',
  kind text not null default 'suggest',
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint sort_results_kind_check check (kind in ('audit', 'suggest', 'apply'))
);

create index if not exists idx_sort_results_user
  on public.sort_results (user_id, created_at desc);

create table if not exists public.user_preferences (
  user_id uuid primary key references auth.users (id) on delete cascade,
  preferences text not null default '',
  updated_at timestamptz not null default now(),
  constraint user_preferences_len check (char_length(preferences) <= 8000)
);

create table if not exists public.user_service_links (
  user_id uuid not null references auth.users (id) on delete cascade,
  provider text not null,
  account_label text not null default '',
  external_id text not null default '',
  updated_at timestamptz not null default now(),
  primary key (user_id, provider),
  constraint user_service_links_provider_check check (provider in ('spotify', 'youtube', 'apple'))
);

alter table public.track_match_cache enable row level security;
alter table public.transfer_history enable row level security;
alter table public.spotify_quota_states enable row level security;
alter table public.migration_checkpoints enable row level security;
alter table public.user_playlists enable row level security;
alter table public.sort_results enable row level security;
alter table public.user_preferences enable row level security;
alter table public.user_service_links enable row level security;

alter table public.transfer_history force row level security;
alter table public.migration_checkpoints force row level security;
alter table public.user_playlists force row level security;
alter table public.sort_results force row level security;
alter table public.user_preferences force row level security;
alter table public.user_service_links force row level security;

revoke all on table public.track_match_cache from anon, authenticated;
revoke all on table public.spotify_quota_states from anon, authenticated;

grant select, insert, update, delete on table public.transfer_history to authenticated;
grant select, insert, update, delete on table public.migration_checkpoints to authenticated;
grant select, insert, update, delete on table public.user_playlists to authenticated;
grant select, insert, update, delete on table public.sort_results to authenticated;
grant select, insert, update, delete on table public.user_preferences to authenticated;
grant select, insert, update, delete on table public.user_service_links to authenticated;

revoke all on table public.transfer_history from anon;
revoke all on table public.migration_checkpoints from anon;
revoke all on table public.user_playlists from anon;
revoke all on table public.sort_results from anon;
revoke all on table public.user_preferences from anon;
revoke all on table public.user_service_links from anon;

-- Owner policies. auth.uid() is wrapped in a subquery so Postgres can cache it per statement.
-- UPDATE policies include WITH CHECK so a row cannot be reassigned to another user.

drop policy if exists transfer_history_select_own on public.transfer_history;
create policy transfer_history_select_own on public.transfer_history
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists transfer_history_insert_own on public.transfer_history;
create policy transfer_history_insert_own on public.transfer_history
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists transfer_history_update_own on public.transfer_history;
create policy transfer_history_update_own on public.transfer_history
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists transfer_history_delete_own on public.transfer_history;
create policy transfer_history_delete_own on public.transfer_history
  for delete to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists migration_checkpoints_select_own on public.migration_checkpoints;
create policy migration_checkpoints_select_own on public.migration_checkpoints
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists migration_checkpoints_insert_own on public.migration_checkpoints;
create policy migration_checkpoints_insert_own on public.migration_checkpoints
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists migration_checkpoints_update_own on public.migration_checkpoints;
create policy migration_checkpoints_update_own on public.migration_checkpoints
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists migration_checkpoints_delete_own on public.migration_checkpoints;
create policy migration_checkpoints_delete_own on public.migration_checkpoints
  for delete to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists user_playlists_select_own on public.user_playlists;
create policy user_playlists_select_own on public.user_playlists
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists user_playlists_insert_own on public.user_playlists;
create policy user_playlists_insert_own on public.user_playlists
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists user_playlists_update_own on public.user_playlists;
create policy user_playlists_update_own on public.user_playlists
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists user_playlists_delete_own on public.user_playlists;
create policy user_playlists_delete_own on public.user_playlists
  for delete to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists sort_results_select_own on public.sort_results;
create policy sort_results_select_own on public.sort_results
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists sort_results_insert_own on public.sort_results;
create policy sort_results_insert_own on public.sort_results
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists sort_results_update_own on public.sort_results;
create policy sort_results_update_own on public.sort_results
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists sort_results_delete_own on public.sort_results;
create policy sort_results_delete_own on public.sort_results
  for delete to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists user_preferences_select_own on public.user_preferences;
create policy user_preferences_select_own on public.user_preferences
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists user_preferences_insert_own on public.user_preferences;
create policy user_preferences_insert_own on public.user_preferences
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists user_preferences_update_own on public.user_preferences;
create policy user_preferences_update_own on public.user_preferences
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists user_preferences_delete_own on public.user_preferences;
create policy user_preferences_delete_own on public.user_preferences
  for delete to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists user_service_links_select_own on public.user_service_links;
create policy user_service_links_select_own on public.user_service_links
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists user_service_links_insert_own on public.user_service_links;
create policy user_service_links_insert_own on public.user_service_links
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists user_service_links_update_own on public.user_service_links;
create policy user_service_links_update_own on public.user_service_links
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists user_service_links_delete_own on public.user_service_links;
create policy user_service_links_delete_own on public.user_service_links
  for delete to authenticated
  using ((select auth.uid()) = user_id);
