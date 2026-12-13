-- Hybrid P2P + Cloud Fallback File Sharing Schema
-- Zero file storage in Postgres; only transfer metadata and state.

create table if not exists public.transfers (
  id text primary key,
  file_name text not null,
  file_size bigint not null check (file_size >= 0),
  mime_type text not null,
  file_hash text,
  mode text not null default 'p2p'
    check (mode in ('p2p', 'cloud_uploading', 'cloud_ready', 'deleted', 'expired')),
  r2_key text,
  r2_upload_id text,
  sender_online boolean not null default true,
  sender_secret text not null,
  download_secret text not null,
  expires_at timestamptz not null default (now() + interval '24 hours'),
  created_at timestamptz not null default now()
);

create index if not exists idx_transfers_expires_at on public.transfers (expires_at);
create index if not exists idx_transfers_mode on public.transfers (mode);

-- Strict Row Level Security: block all direct client reads/writes on transfers.
-- All mutations must go through Edge Functions using SUPABASE_SERVICE_ROLE_KEY.
alter table public.transfers enable row level security;

revoke all on table public.transfers from anon, authenticated;

-- Public read-only view exposing ONLY safe metadata columns.
-- Never exposes sender_secret, download_secret, r2_key, or r2_upload_id.
create or replace view public.public_transfers
with (security_invoker = false) as
select
  id,
  file_name,
  file_size,
  mime_type,
  file_hash,
  mode,
  sender_online,
  expires_at,
  created_at
from public.transfers;

grant select on public.public_transfers to anon, authenticated;
