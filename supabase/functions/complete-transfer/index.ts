import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
} from 'npm:@aws-sdk/client-s3@^3.750.0';
import { errorResponse, handleCors, jsonResponse } from '../_shared/cors.ts';
import { timingSafeEqual } from '../_shared/crypto.ts';
import {
  SUPABASE_STORAGE_BUCKET,
  SUPABASE_STORAGE_UPLOAD_ID,
  getR2BucketName,
  getR2Client,
  isR2Configured,
} from '../_shared/r2.ts';
import { getServiceClient } from '../_shared/supabase.ts';

interface CompleteTransferBody {
  transfer_id?: unknown;
  action?: unknown;
  download_secret?: unknown;
  sender_secret?: unknown;
}

Deno.serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  if (req.method !== 'POST') {
    return errorResponse('Method not allowed', 405);
  }

  let body: CompleteTransferBody;
  try {
    body = (await req.json()) as CompleteTransferBody;
  } catch {
    return errorResponse('Invalid JSON request body', 400);
  }

  const transferId = typeof body.transfer_id === 'string' ? body.transfer_id.trim() : '';
  const action = typeof body.action === 'string' ? body.action.trim() : '';

  if (!transferId) {
    return errorResponse('transfer_id is required', 400);
  }
  if (action !== 'downloaded' && action !== 'abort_upload') {
    return errorResponse("action must be 'downloaded' or 'abort_upload'", 400);
  }

  try {
    const supabase = getServiceClient();
    const { data: transfer, error } = await supabase
      .from('transfers')
      .select('id, mode, retention_mode, r2_key, r2_upload_id, sender_secret, download_secret')
      .eq('id', transferId)
      .maybeSingle();

    if (error) {
      console.error('complete-transfer query failed:', error.message);
      return errorResponse('Failed to look up transfer', 500);
    }
    if (!transfer) {
      return errorResponse('Transfer not found', 404);
    }

    if (action === 'downloaded') {
      const downloadSecret =
        typeof body.download_secret === 'string' ? body.download_secret.trim() : '';
      if (!downloadSecret) {
        return errorResponse('download_secret is required for downloaded action', 400);
      }
      if (!timingSafeEqual(transfer.download_secret, downloadSecret)) {
        return errorResponse('Invalid download_secret', 403);
      }

      if (transfer.mode === 'deleted') {
        return jsonResponse({ deleted: true, retention_mode: transfer.retention_mode });
      }

      if (transfer.retention_mode === '24h') {
        return jsonResponse({ deleted: false, retention_mode: '24h' });
      }

      if (transfer.r2_key) {
        if (!isR2Configured()) {
          const { data: listed } = await supabase.storage
            .from(SUPABASE_STORAGE_BUCKET)
            .list(transfer.r2_key, { limit: 100 });
          const paths = (listed ?? []).map((item) => `${transfer.r2_key}/${item.name}`);
          if (paths.length > 0) {
            await supabase.storage
              .from(SUPABASE_STORAGE_BUCKET)
              .remove(paths)
              .catch(() => {});
          }
        } else {
          const r2 = getR2Client();
          const bucket = getR2BucketName();
          try {
            await r2.send(
              new DeleteObjectCommand({
                Bucket: bucket,
                Key: transfer.r2_key,
              })
            );
          } catch (r2Err) {
            const code = (r2Err as { name?: string })?.name;
            if (code !== 'NoSuchKey') {
              console.error('R2 DeleteObject failed:', r2Err);
              return errorResponse('Failed to delete object from R2', 502);
            }
          }
        }
      }

      const { error: updateError } = await supabase
        .from('transfers')
        .update({
          mode: 'deleted',
          r2_key: null,
          r2_upload_id: null,
        })
        .eq('id', transferId);

      if (updateError) {
        console.error('complete-transfer DB update failed:', updateError.message);
        return errorResponse('Failed to mark transfer deleted', 500);
      }

      return jsonResponse({ deleted: true, retention_mode: 'burn_after_download' });
    }

    // action === 'abort_upload'
    const senderSecret =
      typeof body.sender_secret === 'string' ? body.sender_secret.trim() : '';
    if (!senderSecret) {
      return errorResponse('sender_secret is required for abort_upload action', 400);
    }
    if (!timingSafeEqual(transfer.sender_secret, senderSecret)) {
      return errorResponse('Invalid sender_secret', 403);
    }

    if (
      transfer.r2_key &&
      transfer.r2_upload_id &&
      transfer.r2_upload_id !== SUPABASE_STORAGE_UPLOAD_ID
    ) {
      const r2 = getR2Client();
      const bucket = getR2BucketName();
      try {
        await r2.send(
          new AbortMultipartUploadCommand({
            Bucket: bucket,
            Key: transfer.r2_key,
            UploadId: transfer.r2_upload_id,
          })
        );
      } catch (r2Err) {
        const code = (r2Err as { name?: string })?.name;
        if (code !== 'NoSuchUpload') {
          console.error('R2 AbortMultipartUpload failed:', r2Err);
          return errorResponse('Failed to abort R2 multipart upload', 502);
        }
      }
    } else if (transfer.r2_key && transfer.r2_upload_id === SUPABASE_STORAGE_UPLOAD_ID) {
      const { data: listed } = await supabase.storage
        .from(SUPABASE_STORAGE_BUCKET)
        .list(transfer.r2_key, { limit: 100 });
      const paths = (listed ?? []).map((item) => `${transfer.r2_key}/${item.name}`);
      if (paths.length > 0) {
        await supabase.storage
          .from(SUPABASE_STORAGE_BUCKET)
          .remove(paths)
          .catch(() => {});
      }
    }

    const { error: resetError } = await supabase
      .from('transfers')
      .update({
        mode: 'p2p',
        r2_key: null,
        r2_upload_id: null,
      })
      .eq('id', transferId);

    if (resetError) {
      console.error('complete-transfer abort reset failed:', resetError.message);
      return errorResponse('Failed to reset transfer mode', 500);
    }

    return jsonResponse({ deleted: true });
  } catch (err) {
    console.error('complete-transfer error:', err);
    return errorResponse('Internal server error', 500);
  }
});
