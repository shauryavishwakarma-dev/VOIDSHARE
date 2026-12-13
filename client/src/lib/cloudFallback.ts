import {
  CHUNK_FRAME_HEADER_BYTES,
  CHUNK_SIZE,
  STREAM_HEADER_BYTES,
  encodeStreamHeader,
  encryptChunk,
  frameEncryptedChunk,
  generateBaseIv,
} from './crypto';
import { invokeEdgeFunction } from './supabase';
import type { TransferProgress } from './webrtc';

export const CLOUD_PART_PLAINTEXT_SIZE = 10 * 1024 * 1024; // 10 MB (160 * 64 KB)
const MAX_CONCURRENT_UPLOADS = 3;

interface MultipartInitResponse {
  upload_id?: string;
  uploadId?: string;
  part_size?: number;
}

interface SignPartResponse {
  url?: string;
  signedUrl?: string;
}

interface UploadedPart {
  partNumber: number;
  etag: string;
}

async function encryptSliceForPart(params: {
  file: File;
  partNumber: number;
  startOffset: number;
  endOffset: number;
  encryptionKey: CryptoKey;
  baseIv: Uint8Array;
  signal: AbortSignal;
}): Promise<Blob> {
  const { file, partNumber, startOffset, endOffset, encryptionKey, baseIv, signal } = params;
  const subChunks: BlobPart[] = [];

  if (partNumber === 1) {
    subChunks.push(encodeStreamHeader(baseIv, CHUNK_SIZE));
  }

  const baseChunkIndex = Math.floor(startOffset / CHUNK_SIZE);
  let localOffset = startOffset;
  let localIndex = 0;

  while (localOffset < endOffset) {
    if (signal.aborted) {
      throw new DOMException('Cloud upload aborted', 'AbortError');
    }
    const chunkEnd = Math.min(localOffset + CHUNK_SIZE, endOffset);
    const plainBuffer = await file.slice(localOffset, chunkEnd).arrayBuffer();
    const ciphertext = await encryptChunk(
      encryptionKey,
      baseIv,
      baseChunkIndex + localIndex,
      plainBuffer
    );
    const frame = frameEncryptedChunk(baseChunkIndex + localIndex, ciphertext);
    subChunks.push(frame);

    localOffset = chunkEnd;
    localIndex += 1;
  }

  return new Blob(subChunks, { type: 'application/octet-stream' });
}

function putPartWithProgress(params: {
  url: string;
  body: Blob;
  signal: AbortSignal;
  onProgress: (loadedBytes: number) => void;
}): Promise<string> {
  const { url, body, signal, onProgress } = params;

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Cloud upload aborted', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);

    const onAbort = () => {
      xhr.abort();
      reject(new DOMException('Cloud upload aborted', 'AbortError'));
    };

    signal.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(event.loaded);
      }
    };

    xhr.onload = () => {
      signal.removeEventListener('abort', onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader('ETag') || xhr.getResponseHeader('etag') || '';
        resolve(etag.replace(/"/g, '').trim() || 'part-ok');
      } else {
        reject(new Error(`Storage part upload failed with status ${xhr.status}`));
      }
    };

    xhr.onerror = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('Network error while uploading part to R2.'));
    };

    xhr.send(body);
  });
}

export async function abortCloudUpload(params: {
  transferId: string;
  senderSecret: string;
}): Promise<void> {
  await invokeEdgeFunction('complete-transfer', {
    transfer_id: params.transferId,
    sender_secret: params.senderSecret,
    action: 'abort_upload',
  });
}

export async function uploadFileToCloud(params: {
  transferId: string;
  senderSecret: string;
  file: File;
  encryptionKey: CryptoKey;
  signal: AbortSignal;
  onProgress: (progress: TransferProgress) => void;
  onCompleteBroadcast: () => Promise<void>;
}): Promise<void> {
  const {
    transferId,
    senderSecret,
    file,
    encryptionKey,
    signal,
    onProgress,
    onCompleteBroadcast,
  } = params;

  const initRes = await invokeEdgeFunction<MultipartInitResponse>(
    'r2-multipart-init',
    { transfer_id: transferId, sender_secret: senderSecret },
    signal
  );

  const uploadId = initRes.upload_id ?? initRes.uploadId;
  if (!uploadId) {
    throw new Error('r2-multipart-init did not return an upload_id.');
  }

  const partSliceSize = initRes.part_size && initRes.part_size > 0
    ? initRes.part_size
    : CLOUD_PART_PLAINTEXT_SIZE;

  const baseIv = generateBaseIv();
  const totalParts = Math.max(1, Math.ceil(file.size / partSliceSize));
  const partLoadedBytes = new Array<number>(totalParts).fill(0);
  const partPlaintextBytes = new Array<number>(totalParts).fill(0);
  const completedParts: UploadedPart[] = [];

  for (let i = 0; i < totalParts; i++) {
    const start = i * partSliceSize;
    const end = Math.min(start + partSliceSize, file.size);
    partPlaintextBytes[i] = end - start;
  }

  const totalPlaintext = file.size;
  const startedAt = performance.now();

  const emitProgress = () => {
    const totalUploaded = partLoadedBytes.reduce((sum, n) => sum + n, 0);
    // Clamp displayed bytes to totalPlaintext (framing overhead is < 0.04%)
    const clamped = Math.min(totalUploaded, totalPlaintext);
    const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.05);
    onProgress({
      bytesTransferred: clamped,
      totalBytes: totalPlaintext,
      speedBytesPerSec: totalUploaded / elapsedSec,
    });
  };

  let nextPartIndex = 0;

  const runWorker = async () => {
    while (nextPartIndex < totalParts) {
      if (signal.aborted) {
        throw new DOMException('Cloud upload aborted', 'AbortError');
      }

      const idx = nextPartIndex++;
      const partNumber = idx + 1;
      const startOffset = idx * partSliceSize;
      const endOffset = Math.min(startOffset + partSliceSize, file.size);

      const encryptedPartBlob = await encryptSliceForPart({
        file,
        partNumber,
        startOffset,
        endOffset,
        encryptionKey,
        baseIv,
        signal,
      });

      const signRes = await invokeEdgeFunction<SignPartResponse>(
        'r2-multipart-sign-part',
        {
          transfer_id: transferId,
          sender_secret: senderSecret,
          upload_id: uploadId,
          part_number: partNumber,
        },
        signal
      );

      const presignedUrl = signRes.url ?? signRes.signedUrl;
      if (!presignedUrl) {
        throw new Error(`r2-multipart-sign-part missing URL for part ${partNumber}.`);
      }

      const etag = await putPartWithProgress({
        url: presignedUrl,
        body: encryptedPartBlob,
        signal,
        onProgress: (loaded) => {
          // Map encrypted part progress back to plaintext scale for accurate UI
          const ratio = encryptedPartBlob.size > 0 ? loaded / encryptedPartBlob.size : 1;
          partLoadedBytes[idx] = Math.round(partPlaintextBytes[idx] * ratio);
          emitProgress();
        },
      });

      partLoadedBytes[idx] = partPlaintextBytes[idx];
      emitProgress();
      completedParts.push({ partNumber, etag });
    }
  };

  const workerCount = Math.min(MAX_CONCURRENT_UPLOADS, totalParts);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  completedParts.sort((a, b) => a.partNumber - b.partNumber);

  await invokeEdgeFunction(
    'r2-multipart-complete',
    {
      transfer_id: transferId,
      sender_secret: senderSecret,
      upload_id: uploadId,
      parts: completedParts,
    },
    signal
  );

  await onCompleteBroadcast();
}

export function estimateEncryptedCloudSize(plaintextSize: number): number {
  const chunkCount = Math.max(1, Math.ceil(plaintextSize / CHUNK_SIZE));
  const gcmTagBytes = 16;
  return (
    STREAM_HEADER_BYTES +
    plaintextSize +
    chunkCount * (CHUNK_FRAME_HEADER_BYTES + gcmTagBytes)
  );
}
