-- Upgrade an existing migrate database (the original four tables) to per-user accounts.
-- Paste into the Supabase SQL Editor. Safe to run more than once.
-- Does not store OAuth tokens. Shared caches stay global and keep RLS with no policies.

alter table public.transfer_history
  add column if not exists user_id uuid references auth.users (id) on delete cascade;

alter table public.migration_checkpoints
  add column if not exists user_id uuid references auth.users (id) on delete cascade;

create index if not exists idx_transfer_history_user
  on public.transfer_history (user_id, created_at desc);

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

drop policy if exists transfer_history_select_own on public.transfer_history;
create policy transfer_history_select_own on public.transfer_history
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists transfer_history_insert_own on public.transfer_history;
create policy transfer_history_insert_own on public.transfer_history
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists transfer_history_update_own on public.transfer_history;
create policy transfer_history_update_own on public.transfer_history
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists transfer_history_delete_own on public.transfer_history;
create policy transfer_history_delete_own on public.transfer_history
  for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists migration_checkpoints_select_own on public.migration_checkpoints;
create policy migration_checkpoints_select_own on public.migration_checkpoints
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists migration_checkpoints_insert_own on public.migration_checkpoints;
create policy migration_checkpoints_insert_own on public.migration_checkpoints
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists migration_checkpoints_update_own on public.migration_checkpoints;
create policy migration_checkpoints_update_own on public.migration_checkpoints
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists migration_checkpoints_delete_own on public.migration_checkpoints;
create policy migration_checkpoints_delete_own on public.migration_checkpoints
  for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists user_playlists_select_own on public.user_playlists;
create policy user_playlists_select_own on public.user_playlists
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_playlists_insert_own on public.user_playlists;
create policy user_playlists_insert_own on public.user_playlists
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_playlists_update_own on public.user_playlists;
create policy user_playlists_update_own on public.user_playlists
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists user_playlists_delete_own on public.user_playlists;
create policy user_playlists_delete_own on public.user_playlists
  for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists sort_results_select_own on public.sort_results;
create policy sort_results_select_own on public.sort_results
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists sort_results_insert_own on public.sort_results;
create policy sort_results_insert_own on public.sort_results
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists sort_results_update_own on public.sort_results;
create policy sort_results_update_own on public.sort_results
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists sort_results_delete_own on public.sort_results;
create policy sort_results_delete_own on public.sort_results
  for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists user_preferences_select_own on public.user_preferences;
create policy user_preferences_select_own on public.user_preferences
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_preferences_insert_own on public.user_preferences;
create policy user_preferences_insert_own on public.user_preferences
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_preferences_update_own on public.user_preferences;
create policy user_preferences_update_own on public.user_preferences
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists user_preferences_delete_own on public.user_preferences;
create policy user_preferences_delete_own on public.user_preferences
  for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists user_service_links_select_own on public.user_service_links;
create policy user_service_links_select_own on public.user_service_links
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_service_links_insert_own on public.user_service_links;
create policy user_service_links_insert_own on public.user_service_links
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_service_links_update_own on public.user_service_links;
create policy user_service_links_update_own on public.user_service_links
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists user_service_links_delete_own on public.user_service_links;
create policy user_service_links_delete_own on public.user_service_links
  for delete to authenticated using ((select auth.uid()) = user_id);
