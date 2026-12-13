import {
  AbortMultipartUploadCommand,
  CreateMultipartUploadCommand,
} from 'npm:@aws-sdk/client-s3@^3.750.0';
import { errorResponse, handleCors, jsonResponse } from '../_shared/cors.ts';
import { timingSafeEqual } from '../_shared/crypto.ts';
import {
  R2_PART_SIZE_BYTES,
  SUPABASE_STORAGE_PART_SIZE_BYTES,
  SUPABASE_STORAGE_UPLOAD_ID,
  getMaxCloudBytes,
  getR2BucketName,
  getR2Client,
  isR2Configured,
} from '../_shared/r2.ts';
import { getServiceClient } from '../_shared/supabase.ts';

interface MultipartInitBody {
  transfer_id?: unknown;
  sender_secret?: unknown;
}

Deno.serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  if (req.method !== 'POST') {
    return errorResponse('Method not allowed', 405);
  }

  let body: MultipartInitBody;
  try {
    body = (await req.json()) as MultipartInitBody;
  } catch {
    return errorResponse('Invalid JSON request body', 400);
  }

  const transferId = typeof body.transfer_id === 'string' ? body.transfer_id.trim() : '';
  const senderSecret =
    typeof body.sender_secret === 'string' ? body.sender_secret.trim() : '';

  if (!transferId || !senderSecret) {
    return errorResponse('transfer_id and sender_secret are required', 400);
  }

  try {
    const supabase = getServiceClient();
    const { data: transfer, error } = await supabase
      .from('transfers')
      .select('id, file_size, mode, sender_secret, expires_at')
      .eq('id', transferId)
      .maybeSingle();

    if (error) {
      console.error('r2-multipart-init query failed:', error.message);
      return errorResponse('Failed to look up transfer', 500);
    }
    if (!transfer) {
      return errorResponse('Transfer not found', 404);
    }
    if (!timingSafeEqual(transfer.sender_secret, senderSecret)) {
      return errorResponse('Invalid sender_secret', 403);
    }
    if (
      transfer.mode === 'deleted' ||
      transfer.mode === 'expired' ||
      new Date(transfer.expires_at).getTime() <= Date.now()
    ) {
      return errorResponse('Transfer has expired or been deleted', 410);
    }
    if (transfer.mode === 'cloud_ready') {
      return errorResponse('Transfer is already uploaded to cloud', 409);
    }

    const maxCloudBytes = getMaxCloudBytes();
    if (Number(transfer.file_size) > maxCloudBytes) {
      return errorResponse(
        `File size exceeds cloud fallback limit (${maxCloudBytes} bytes)`,
        413
      );
    }

    if (!isR2Configured()) {
      const folderPrefix = `transfers/${transferId}/${crypto.randomUUID()}`;
      const { error: updateError } = await supabase
        .from('transfers')
        .update({
          mode: 'cloud_uploading',
          r2_key: folderPrefix,
          r2_upload_id: SUPABASE_STORAGE_UPLOAD_ID,
        })
        .eq('id', transferId);

      if (updateError) {
        console.error('supabase storage init DB update failed:', updateError.message);
        return errorResponse('Failed to persist upload state', 500);
      }

      return jsonResponse({
        upload_id: SUPABASE_STORAGE_UPLOAD_ID,
        r2_key: folderPrefix,
        part_size: SUPABASE_STORAGE_PART_SIZE_BYTES,
      });
    }

    const storageKey = `transfers/${transferId}/${crypto.randomUUID()}.enc`;

    const r2 = getR2Client();
    const bucket = getR2BucketName();

    const createRes = await r2.send(
      new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: storageKey,
        ContentType: 'application/octet-stream',
      })
    );

    if (!createRes.UploadId) {
      return errorResponse('R2 did not return an UploadId', 502);
    }

    const { error: updateError } = await supabase
      .from('transfers')
      .update({
        mode: 'cloud_uploading',
        r2_key: storageKey,
        r2_upload_id: createRes.UploadId,
      })
      .eq('id', transferId);

    if (updateError) {
      console.error('r2-multipart-init DB update failed:', updateError.message);
      await r2
        .send(
          new AbortMultipartUploadCommand({
            Bucket: bucket,
            Key: storageKey,
            UploadId: createRes.UploadId,
          })
        )
        .catch(() => {});
      return errorResponse('Failed to persist multipart upload state', 500);
    }

    return jsonResponse({
      upload_id: createRes.UploadId,
      r2_key: storageKey,
      part_size: R2_PART_SIZE_BYTES,
    });
  } catch (err) {
    console.error('r2-multipart-init error:', err);
    return errorResponse('Internal server error', 500);
  }
});
