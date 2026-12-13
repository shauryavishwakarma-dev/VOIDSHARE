import { GetObjectCommand } from 'npm:@aws-sdk/client-s3@^3.750.0';
import { getSignedUrl } from 'npm:@aws-sdk/s3-request-presigner@^3.750.0';
import { errorResponse, handleCors, jsonResponse } from '../_shared/cors.ts';
import {
  SUPABASE_STORAGE_BUCKET,
  getR2BucketName,
  getR2Client,
  isR2Configured,
} from '../_shared/r2.ts';
import { getServiceClient } from '../_shared/supabase.ts';

interface DownloadUrlBody {
  transfer_id?: unknown;
}

const DOWNLOAD_URL_EXPIRES_SECONDS = 60 * 60; // 1 hour

Deno.serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  if (req.method !== 'POST') {
    return errorResponse('Method not allowed', 405);
  }

  let body: DownloadUrlBody;
  try {
    body = (await req.json()) as DownloadUrlBody;
  } catch {
    return errorResponse('Invalid JSON request body', 400);
  }

  const transferId = typeof body.transfer_id === 'string' ? body.transfer_id.trim() : '';
  if (!transferId) {
    return errorResponse('transfer_id is required', 400);
  }

  try {
    const supabase = getServiceClient();
    const { data: transfer, error } = await supabase
      .from('transfers')
      .select(
        'id, file_name, file_size, mime_type, file_hash, mode, r2_key, download_secret, expires_at'
      )
      .eq('id', transferId)
      .maybeSingle();

    if (error) {
      console.error('r2-download-url query failed:', error.message);
      return errorResponse('Failed to look up transfer', 500);
    }
    if (!transfer) {
      return errorResponse('Transfer not found', 404);
    }
    if (
      transfer.mode === 'deleted' ||
      transfer.mode === 'expired' ||
      new Date(transfer.expires_at).getTime() <= Date.now()
    ) {
      return errorResponse('Transfer has expired or been deleted', 410);
    }
    if (transfer.mode !== 'cloud_ready' || !transfer.r2_key) {
      return errorResponse('Transfer is not ready for cloud download', 409);
    }

    let url: string;
    let urls: string[] | undefined;
    if (!isR2Configured()) {
      const { data: listed, error: listErr } = await supabase.storage
        .from(SUPABASE_STORAGE_BUCKET)
        .list(transfer.r2_key, {
          limit: 100,
          sortBy: { column: 'name', order: 'asc' },
        });

      if (listErr || !listed || listed.length === 0) {
        console.error('supabase storage list failed:', listErr?.message);
        return errorResponse('Failed to locate cloud storage parts', 502);
      }

      const partPaths = listed
        .filter((item) => item.name.endsWith('.enc'))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((item) => `${transfer.r2_key}/${item.name}`);

      const { data: signedList, error: signErr } = await supabase.storage
        .from(SUPABASE_STORAGE_BUCKET)
        .createSignedUrls(partPaths, DOWNLOAD_URL_EXPIRES_SECONDS);

      if (signErr || !signedList || signedList.length === 0) {
        console.error('supabase storage signed download failed:', signErr?.message);
        return errorResponse('Failed to sign Supabase Storage download URLs', 502);
      }

      urls = signedList.map((entry) => entry.signedUrl);
      url = urls[0];
    } else {
      const r2 = getR2Client();
      const bucket = getR2BucketName();
      const command = new GetObjectCommand({
        Bucket: bucket,
        Key: transfer.r2_key,
      });
      url = await getSignedUrl(r2, command, {
        expiresIn: DOWNLOAD_URL_EXPIRES_SECONDS,
      });
    }

    return jsonResponse({
      url,
      ...(urls ? { urls } : {}),
      file_name: transfer.file_name,
      file_size: transfer.file_size,
      mime_type: transfer.mime_type,
      file_hash: transfer.file_hash,
      download_secret: transfer.download_secret,
    });
  } catch (err) {
    console.error('r2-download-url error:', err);
    return errorResponse('Internal server error', 500);
  }
});
