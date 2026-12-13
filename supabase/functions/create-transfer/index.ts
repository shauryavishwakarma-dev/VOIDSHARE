import { errorResponse, handleCors, jsonResponse } from '../_shared/cors.ts';
import { generateSecret, generateTransferId } from '../_shared/crypto.ts';
import { getServiceClient } from '../_shared/supabase.ts';

interface CreateTransferBody {
  file_name?: unknown;
  file_size?: unknown;
  mime_type?: unknown;
  file_hash?: unknown;
  retention_mode?: unknown;
  passphrase_salt?: unknown;
  encrypted_manifest?: unknown;
}

Deno.serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  if (req.method !== 'POST') {
    return errorResponse('Method not allowed', 405);
  }

  let body: CreateTransferBody;
  try {
    body = (await req.json()) as CreateTransferBody;
  } catch {
    return errorResponse('Invalid JSON request body', 400);
  }

  const fileName = typeof body.file_name === 'string' ? body.file_name.trim() : '';
  const fileSize = typeof body.file_size === 'number' ? body.file_size : Number.NaN;
  const mimeType =
    typeof body.mime_type === 'string' && body.mime_type.trim().length > 0
      ? body.mime_type.trim()
      : 'application/octet-stream';
  const fileHash =
    typeof body.file_hash === 'string' && body.file_hash.trim().length > 0
      ? body.file_hash.trim()
      : null;
  const retentionMode =
    body.retention_mode === '24h' ? '24h' : 'burn_after_download';
  const passphraseSalt =
    typeof body.passphrase_salt === 'string' && body.passphrase_salt.trim().length > 0
      ? body.passphrase_salt.trim()
      : null;
  const encryptedManifest =
    typeof body.encrypted_manifest === 'string' && body.encrypted_manifest.trim().length > 0
      ? body.encrypted_manifest.trim()
      : null;

  if (!fileName || fileName.length > 512) {
    return errorResponse('file_name must be a non-empty string (max 512 chars)', 400);
  }
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
    return errorResponse('file_size must be a non-negative integer', 400);
  }

  const id = generateTransferId(12);
  const senderSecret = generateSecret();
  const downloadSecret = generateSecret();

  try {
    const supabase = getServiceClient();
    const { data, error } = await supabase
      .from('transfers')
      .insert({
        id,
        file_name: fileName,
        file_size: fileSize,
        mime_type: mimeType,
        file_hash: fileHash,
        retention_mode: retentionMode,
        passphrase_salt: passphraseSalt,
        encrypted_manifest: encryptedManifest,
        mode: 'p2p',
        sender_online: true,
        sender_secret: senderSecret,
        download_secret: downloadSecret,
      })
      .select('id, sender_secret, download_secret, expires_at')
      .single();

    if (error || !data) {
      console.error('create-transfer insert failed:', error?.message);
      return errorResponse('Failed to create transfer record', 500);
    }

    return jsonResponse(
      {
        id: data.id,
        sender_secret: data.sender_secret,
        download_secret: data.download_secret,
        expires_at: data.expires_at,
      },
      201
    );
  } catch (err) {
    console.error('create-transfer error:', err);
    return errorResponse('Internal server error', 500);
  }
});
