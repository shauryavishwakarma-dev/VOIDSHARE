import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export type TransferMode = 'p2p' | 'cloud_uploading' | 'cloud_ready' | 'deleted' | 'expired';
export type RetentionMode = 'burn_after_download' | '24h';

export interface PublicTransfer {
  id: string;
  file_name: string;
  file_size: number;
  mime_type?: string | null;
  file_hash?: string | null;
  mode: TransferMode;
  retention_mode?: RetentionMode;
  passphrase_salt?: string | null;
  encrypted_manifest?: string | null;
  expires_at?: string | null;
  created_at?: string;
}

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim() ?? '';
const SUPABASE_ANON_KEY =
  (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim() ?? '';

const DEFAULT_MAX_CLOUD_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB
const parsedMaxCloud = Number(import.meta.env.VITE_MAX_CLOUD_BYTES);
export const MAX_CLOUD_BYTES =
  Number.isFinite(parsedMaxCloud) && parsedMaxCloud > 0
    ? parsedMaxCloud
    : DEFAULT_MAX_CLOUD_BYTES;

export const isSupabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

let _client: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient {
  if (!isSupabaseConfigured) {
    throw new Error(
      'Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in .env.'
    );
  }
  if (!_client) {
    _client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      realtime: {
        params: {
          eventsPerSecond: 40,
        },
      },
    });
  }
  return _client;
}

export function getEdgeFunctionUrl(name: string): string {
  if (!SUPABASE_URL) {
    throw new Error('VITE_SUPABASE_URL is not configured.');
  }
  return `${SUPABASE_URL.replace(/\/+$/, '')}/functions/v1/${name}`;
}

export async function invokeEdgeFunction<TResponse, TBody = unknown>(
  name: string,
  body: TBody,
  signal?: AbortSignal
): Promise<TResponse> {
  if (!isSupabaseConfigured) {
    throw new Error(
      'Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in .env.'
    );
  }
  const res = await fetch(getEdgeFunctionUrl(name), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const json = (await res.json()) as { error?: string; message?: string };
      detail = json.error || json.message || detail;
    } catch {
      // ignore non-JSON error bodies
    }
    throw new Error(`Edge function ${name} failed: ${detail}`);
  }

  return (await res.json()) as TResponse;
}

export async function fetchPublicTransfer(transferId: string): Promise<PublicTransfer | null> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('public_transfers')
    .select(
      'id, file_name, file_size, mime_type, file_hash, mode, retention_mode, passphrase_salt, encrypted_manifest, expires_at, created_at'
    )
    .eq('id', transferId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to fetch transfer metadata: ${error.message}`);
  }
  return data as PublicTransfer | null;
}

export async function createTransferRecord(params: {
  fileName: string;
  fileSize: number;
  mimeType: string;
  fileHash?: string | null;
  retentionMode?: RetentionMode;
  passphraseSalt?: string | null;
  encryptedManifest?: string | null;
}): Promise<{ transferId: string; senderSecret: string }> {
  const data = await invokeEdgeFunction<{
    id?: string;
    transfer_id?: string;
    sender_secret: string;
  }>('create-transfer', {
    file_name: params.fileName,
    file_size: params.fileSize,
    mime_type: params.mimeType || 'application/octet-stream',
    file_hash: params.fileHash ?? null,
    retention_mode: params.retentionMode ?? 'burn_after_download',
    passphrase_salt: params.passphraseSalt ?? null,
    encrypted_manifest: params.encryptedManifest ?? null,
  });

  const transferId = data.transfer_id ?? data.id;
  if (!transferId || !data.sender_secret) {
    throw new Error('Invalid response from create-transfer edge function.');
  }
  return { transferId, senderSecret: data.sender_secret };
}
