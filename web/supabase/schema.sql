-- The Rail — database schema (Supabase / Postgres)
--
-- How to use: open your Supabase project → SQL Editor → paste this whole file → Run.
-- Safe to re-run: each statement only creates something if it doesn't already exist.
--
-- Phase 1 (see PROJECT.md §5): single-owner mode, no accounts yet, so there is no
-- `user_id` column and no row-level security. Revisit both before inviting other people.

create extension if not exists pgcrypto; -- for gen_random_uuid()

create table if not exists items (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  category text not null,
  color text not null default '',
  palette text[] not null default '{}',
  pattern text not null default 'solid',
  material text not null default '',
  formality smallint not null default 3,
  seasons text[] not null default '{}',
  notes text not null default '',
  image_path text,          -- path inside the `wardrobe-images` storage bucket, if any —
                             -- this is whatever should currently be *displayed* (the
                             -- original upload, or a cleaned-up/corrected version of it)
  original_image_path text, -- the true source photo, set once at upload and never
                             -- overwritten — corrections are grounded against this, not
                             -- against a possibly-already-wrong generated image
  previous_state jsonb,      -- one-level undo: the full catalogued state (fields + the
                             -- image_path) as it was just before the last correction, so
                             -- "undo this correction" can put everything back. Cleared once
                             -- undone. Null when there's nothing to undo.
  needs_review boolean not null default false, -- the tagger inferred details it couldn't
                             -- actually see (a garment partly hidden behind another layer,
                             -- cropped, folded) — surface a "check this" nudge. Cleared
                             -- when the owner edits the item (that counts as reviewing it).
  review_note text,          -- short phrase on what was inferred, e.g. "sleeve length
                             -- hidden under jacket"
  duplicate_of uuid references items(id) on delete set null, -- set on the newer of a
                             -- suspected-duplicate pair, pointing at the earlier item. Null
                             -- = not flagged. `on delete set null` so deleting the other
                             -- item (via any path, not just the duplicate-review flow)
                             -- can't leave a dangling reference.
  duplicate_note text,       -- why the model thinks so
  duplicate_confidence real, -- 0-1, for tuning the flagging threshold later
  source text,               -- originating product URL, if added via a link
  added timestamptz not null default now()
);

-- Existing tables from before these columns existed:
alter table items add column if not exists original_image_path text;
alter table items add column if not exists previous_state jsonb;
alter table items add column if not exists needs_review boolean not null default false;
alter table items add column if not exists review_note text;
alter table items add column if not exists duplicate_of uuid references items(id) on delete set null;
-- "To check": a piece the tagger was unsure about waits here until the person adds or discards it.
alter table items add column if not exists pending boolean not null default false;
alter table items add column if not exists duplicate_note text;
alter table items add column if not exists duplicate_confidence real;

create index if not exists items_category_idx on items (category);
create index if not exists items_added_idx on items (added desc);
create index if not exists items_duplicate_of_idx on items (duplicate_of);

-- Storage bucket for garment photos. Public read (URLs are unguessable UUID paths, and
-- there's nothing sensitive in a photo of a shirt) — reconsider before a multi-user phase.
insert into storage.buckets (id, name, public)
values ('wardrobe-images', 'wardrobe-images', true)
on conflict (id) do nothing;

-- Accounts (PROJECT.md §5 item 23) ----------------------------------------------------
--
-- Every wardrobe item now belongs to a Supabase Auth user. The app reads and writes through
-- the service-role key (which bypasses row-level security) and scopes every query by user_id
-- itself — lib/items.ts takes a required userId on every function so that can't be forgotten
-- without a compile error. Row-level security is switched on *with no policies* as a second
-- layer: it denies everything to the public anon/authenticated roles, so even someone who
-- obtained the anon key (which is not a secret in most Supabase apps) can't read a row.
--
-- user_id starts nullable so existing rows survive the migration. Once the owner has signed
-- up, run scripts/assign-existing-items.mjs to claim them, then (optionally, once nothing is
-- null) lock it down:
--   alter table items alter column user_id set not null;
alter table items add column if not exists user_id uuid references auth.users(id) on delete cascade;
create index if not exists items_user_id_idx on items (user_id);
alter table items enable row level security;

-- Google Photos import (PROJECT.md §5) — each user's own OAuth tokens, so the app can open a
-- Google Photos Picker session on their behalf without asking them to sign in every time.
-- Keyed by user, never shared: it was one fixed 'owner' row while the app had no accounts,
-- which would have let any user's "Import from Google Photos" open someone else's library.
-- If the old single-row table is still there, drop it — its tokens belong to the owner and
-- expire within days anyway (Google testing-mode refresh tokens last 7 days), so reconnecting
-- once is the whole cost.
do $$
begin
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'google_oauth_tokens')
     and not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'google_oauth_tokens' and column_name = 'user_id') then
    drop table google_oauth_tokens;
  end if;
end $$;

create table if not exists google_oauth_tokens (
  user_id uuid primary key references auth.users(id) on delete cascade,
  access_token text not null,
  refresh_token text not null,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table google_oauth_tokens enable row level security;

-- Recommended outfits (PROJECT.md §5 item 27) — the outfits worked out for each item, kept so
-- opening an item never costs an AI request unless something has really changed. One row per
-- (user, item): `outfits` is a list of {itemIds, why}. `status` lets two open tabs avoid
-- generating the same item twice. Rows go away with their user or their item. RLS is on with no
-- policies, like every other table: the public anon key can read nothing.
create table if not exists outfit_sets (
  user_id uuid not null references auth.users(id) on delete cascade,
  hero_item_id uuid not null references items(id) on delete cascade,
  status text not null check (status in ('generating', 'ready', 'failed')),
  outfits jsonb not null default '[]'::jsonb,
  wardrobe_size integer,
  engine_version text,
  error text,
  started_at timestamptz,
  generated_at timestamptz,
  primary key (user_id, hero_item_id)
);
alter table outfit_sets enable row level security;

-- Per-person AI spend tracking (PROJECT.md §5 item 30). One row per AI call: who it was for, what
-- kind of call, how big, and an ESTIMATED cost (list prices, see lib/usage.ts). `user_id` is kept
-- (set to null) if the person's account is deleted, so the owner's totals stay honest. RLS is on
-- with no policies, like every other table: the public anon key can read nothing.
create table if not exists ai_usage (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  user_id uuid references auth.users(id) on delete set null,
  provider text not null check (provider in ('claude', 'gemini')),
  model text not null,
  action text not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cost_usd numeric(12, 6) not null default 0
);
create index if not exists ai_usage_user_created on ai_usage (user_id, created_at);
alter table ai_usage enable row level security;

-- The totals the Invite page shows: this calendar month (UTC) and all time, per person.
-- Callable only with the server's service key; the public anon key cannot run it.
create or replace function ai_spend_by_user()
returns table (user_id uuid, month_usd numeric, total_usd numeric, month_calls bigint)
language sql
stable
as $$
  select
    u.user_id,
    coalesce(sum(u.cost_usd) filter (where u.created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'), 0),
    coalesce(sum(u.cost_usd), 0),
    count(*) filter (where u.created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc')
  from ai_usage u
  group by u.user_id;
$$;
revoke all on function ai_spend_by_user() from public, anon, authenticated;
grant execute on function ai_spend_by_user() to service_role;
