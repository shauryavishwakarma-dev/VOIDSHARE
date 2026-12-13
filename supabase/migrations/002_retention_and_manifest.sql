-- Add Cloud Fallback retention mode, optional PBKDF2 passphrase salt,
-- and zero-knowledge encrypted file manifest.

alter table public.transfers
  add column if not exists retention_mode text not null default 'burn_after_download'
    check (retention_mode in ('burn_after_download', '24h')),
  add column if not exists passphrase_salt text,
  add column if not exists encrypted_manifest text;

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
  created_at,
  retention_mode,
  passphrase_salt,
  encrypted_manifest
from public.transfers;

grant select on public.public_transfers to anon, authenticated;
