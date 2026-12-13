import { CompleteMultipartUploadCommand } from 'npm:@aws-sdk/client-s3@^3.750.0';
import { errorResponse, handleCors, jsonResponse } from '../_shared/cors.ts';
import { timingSafeEqual } from '../_shared/crypto.ts';
import {
  SUPABASE_STORAGE_UPLOAD_ID,
  getR2BucketName,
  getR2Client,
} from '../_shared/r2.ts';
import { getServiceClient } from '../_shared/supabase.ts';

interface RawPartInput {
  ETag?: unknown;
  PartNumber?: unknown;
  etag?: unknown;
  partNumber?: unknown;
}

interface MultipartCompleteBody {
  transfer_id?: unknown;
  sender_secret?: unknown;
  parts?: unknown;
  file_hash?: unknown;
}

Deno.serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  if (req.method !== 'POST') {
    return errorResponse('Method not allowed', 405);
  }

  let body: MultipartCompleteBody;
  try {
    body = (await req.json()) as MultipartCompleteBody;
  } catch {
    return errorResponse('Invalid JSON request body', 400);
  }

  const transferId = typeof body.transfer_id === 'string' ? body.transfer_id.trim() : '';
  const senderSecret =
    typeof body.sender_secret === 'string' ? body.sender_secret.trim() : '';
  const fileHash =
    typeof body.file_hash === 'string' && body.file_hash.trim().length > 0
      ? body.file_hash.trim()
      : null;

  if (!transferId || !senderSecret) {
    return errorResponse('transfer_id and sender_secret are required', 400);
  }
  if (!Array.isArray(body.parts) || body.parts.length === 0) {
    return errorResponse('parts must be a non-empty array', 400);
  }

  const normalizedParts: { ETag: string; PartNumber: number }[] = [];
  for (const item of body.parts as RawPartInput[]) {
    const rawEtag = typeof item?.ETag === 'string' ? item.ETag : item?.etag;
    const rawPartNum =
      typeof item?.PartNumber === 'number' ? item.PartNumber : item?.partNumber;

    if (
      typeof rawEtag !== 'string' ||
      rawEtag.trim().length === 0 ||
      typeof rawPartNum !== 'number' ||
      !Number.isInteger(rawPartNum) ||
      rawPartNum < 1
    ) {
      return errorResponse('Each part must include valid ETag and PartNumber', 400);
    }

    normalizedParts.push({
      ETag: rawEtag.trim(),
      PartNumber: rawPartNum,
    });
  }

  normalizedParts.sort((a, b) => a.PartNumber - b.PartNumber);

  try {
    const supabase = getServiceClient();
    const { data: transfer, error } = await supabase
      .from('transfers')
      .select('id, mode, r2_key, r2_upload_id, sender_secret, expires_at')
      .eq('id', transferId)
      .maybeSingle();

    if (error) {
      console.error('r2-multipart-complete query failed:', error.message);
      return errorResponse('Failed to look up transfer', 500);
    }
    if (!transfer) {
      return errorResponse('Transfer not found', 404);
    }
    if (!timingSafeEqual(transfer.sender_secret, senderSecret)) {
      return errorResponse('Invalid sender_secret', 403);
    }
    if (new Date(transfer.expires_at).getTime() <= Date.now()) {
      return errorResponse('Transfer has expired', 410);
    }
    if (
      transfer.mode !== 'cloud_uploading' ||
      !transfer.r2_key ||
      !transfer.r2_upload_id
    ) {
      return errorResponse('Transfer does not have an active multipart upload', 409);
    }

    if (transfer.r2_upload_id !== SUPABASE_STORAGE_UPLOAD_ID) {
      const r2 = getR2Client();
      const bucket = getR2BucketName();

      try {
        await r2.send(
          new CompleteMultipartUploadCommand({
            Bucket: bucket,
            Key: transfer.r2_key,
            UploadId: transfer.r2_upload_id,
            MultipartUpload: {
              Parts: normalizedParts,
            },
          })
        );
      } catch (r2Err) {
        console.error('R2 CompleteMultipartUpload failed:', r2Err);
        return errorResponse('Failed to finalize R2 multipart upload', 502);
      }
    }

    const { error: updateError } = await supabase
      .from('transfers')
      .update({
        mode: 'cloud_ready',
        sender_online: false,
        r2_upload_id: null,
        ...(fileHash ? { file_hash: fileHash } : {}),
      })
      .eq('id', transferId);

    if (updateError) {
      console.error('r2-multipart-complete DB update failed:', updateError.message);
      return errorResponse('Failed to update transfer state', 500);
    }

    return jsonResponse({ status: 'cloud_ready' });
  } catch (err) {
    console.error('r2-multipart-complete error:', err);
    return errorResponse('Internal server error', 500);
  }
});
