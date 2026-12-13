import { S3Client } from 'npm:@aws-sdk/client-s3@^3.750.0';

const DEFAULT_MAX_CLOUD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

export const R2_PART_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
export const SUPABASE_STORAGE_BUCKET = 'transfers';
export const SUPABASE_STORAGE_PART_SIZE_BYTES = 40 * 1024 * 1024; // 40 MB per part (< 50 MB Supabase object limit)
export const SUPABASE_STORAGE_MAX_CLOUD_BYTES = 1000 * 1024 * 1024; // 1000 MB (~1 GB free tier)
export const SUPABASE_STORAGE_UPLOAD_ID = 'supabase-storage';

export function isR2Configured(): boolean {
  return Boolean(
    Deno.env.get('R2_ACCOUNT_ID') &&
      Deno.env.get('R2_ACCESS_KEY_ID') &&
      Deno.env.get('R2_SECRET_ACCESS_KEY') &&
      Deno.env.get('R2_BUCKET_NAME')
  );
}

export function getR2Client(): S3Client {
  const accountId = Deno.env.get('R2_ACCOUNT_ID');
  const accessKeyId = Deno.env.get('R2_ACCESS_KEY_ID');
  const secretAccessKey = Deno.env.get('R2_SECRET_ACCESS_KEY');

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error(
      'Missing R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, or R2_SECRET_ACCESS_KEY environment variable.'
    );
  }

  return new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });
}

export function getR2BucketName(): string {
  const bucket = Deno.env.get('R2_BUCKET_NAME');
  if (!bucket) {
    throw new Error('Missing R2_BUCKET_NAME environment variable.');
  }
  return bucket;
}

export function getMaxCloudBytes(): number {
  if (!isR2Configured()) {
    return SUPABASE_STORAGE_MAX_CLOUD_BYTES;
  }
  const raw = Deno.env.get('MAX_CLOUD_BYTES');
  if (!raw) return DEFAULT_MAX_CLOUD_BYTES;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CLOUD_BYTES;
}
