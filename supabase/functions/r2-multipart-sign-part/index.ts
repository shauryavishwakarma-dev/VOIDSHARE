import { UploadPartCommand } from 'npm:@aws-sdk/client-s3@^3.750.0';
import { getSignedUrl } from 'npm:@aws-sdk/s3-request-presigner@^3.750.0';
import { errorResponse, handleCors, jsonResponse } from '../_shared/cors.ts';
import { timingSafeEqual } from '../_shared/crypto.ts';
import {
  SUPABASE_STORAGE_BUCKET,
  SUPABASE_STORAGE_UPLOAD_ID,
  getR2BucketName,
  getR2Client,
} from '../_shared/r2.ts';
import { getServiceClient } from '../_shared/supabase.ts';

interface SignPartBody {
  transfer_id?: unknown;
  sender_secret?: unknown;
  part_number?: unknown;
}

const PRESIGN_EXPIRES_SECONDS = 15 * 60; // 15 minutes

Deno.serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  if (req.method !== 'POST') {
    return errorResponse('Method not allowed', 405);
  }

  let body: SignPartBody;
  try {
    body = (await req.json()) as SignPartBody;
  } catch {
    return errorResponse('Invalid JSON request body', 400);
  }

  const transferId = typeof body.transfer_id === 'string' ? body.transfer_id.trim() : '';
  const senderSecret =
    typeof body.sender_secret === 'string' ? body.sender_secret.trim() : '';
  const partNumber =
    typeof body.part_number === 'number' ? body.part_number : Number.NaN;

  if (!transferId || !senderSecret) {
    return errorResponse('transfer_id and sender_secret are required', 400);
  }
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return errorResponse('part_number must be an integer between 1 and 10000', 400);
  }

  try {
    const supabase = getServiceClient();
    const { data: transfer, error } = await supabase
      .from('transfers')
      .select('id, mode, r2_key, r2_upload_id, sender_secret, expires_at')
      .eq('id', transferId)
      .maybeSingle();

    if (error) {
      console.error('r2-multipart-sign-part query failed:', error.message);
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

    if (transfer.r2_upload_id === SUPABASE_STORAGE_UPLOAD_ID) {
      const partPath = `${transfer.r2_key}/part-${String(partNumber).padStart(5, '0')}.enc`;
      const { data: signed, error: signErr } = await supabase.storage
        .from(SUPABASE_STORAGE_BUCKET)
        .createSignedUploadUrl(partPath);

      if (signErr || !signed?.signedUrl) {
        console.error('supabase storage sign upload failed:', signErr?.message);
        return errorResponse('Failed to sign Supabase Storage upload URL', 502);
      }

      return jsonResponse({
        url: signed.signedUrl,
        part_number: partNumber,
      });
    }

    const r2 = getR2Client();
    const bucket = getR2BucketName();

    const command = new UploadPartCommand({
      Bucket: bucket,
      Key: transfer.r2_key,
      UploadId: transfer.r2_upload_id,
      PartNumber: partNumber,
    });

    const url = await getSignedUrl(r2, command, {
      expiresIn: PRESIGN_EXPIRES_SECONDS,
    });

    return jsonResponse({
      url,
      part_number: partNumber,
    });
  } catch (err) {
    console.error('r2-multipart-sign-part error:', err);
    return errorResponse('Internal server error', 500);
  }
});
