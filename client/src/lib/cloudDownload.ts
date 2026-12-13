import {
  CHUNK_FRAME_HEADER_BYTES,
  STREAM_HEADER_BYTES,
  decodeStreamHeader,
  decryptChunk,
} from './crypto';
import type { DiskFileWriter } from './fileWriter';
import { IncrementalSha256 } from './sha256';
import { invokeEdgeFunction } from './supabase';
import type { TransferProgress } from './webrtc';

interface R2DownloadUrlResponse {
  url?: string;
  signedUrl?: string;
  urls?: string[];
  download_secret: string;
}

class RollingByteBuffer {
  private buf = new Uint8Array(0);
  private offset = 0;

  get available(): number {
    return this.buf.byteLength - this.offset;
  }

  append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const remaining = this.available;
    const next = new Uint8Array(remaining + chunk.byteLength);
    if (remaining > 0) {
      next.set(this.buf.subarray(this.offset), 0);
    }
    next.set(chunk, remaining);
    this.buf = next;
    this.offset = 0;
  }

  peek(length: number): Uint8Array {
    return this.buf.subarray(this.offset, this.offset + length);
  }

  consume(length: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(length);
    out.set(this.buf.subarray(this.offset, this.offset + length));
    this.offset += length;
    if (this.offset === this.buf.byteLength) {
      this.buf = new Uint8Array(0);
      this.offset = 0;
    } else if (this.offset > 256 * 1024) {
      const remaining = this.available;
      const compacted = new Uint8Array(remaining);
      compacted.set(this.buf.subarray(this.offset));
      this.buf = compacted;
      this.offset = 0;
    }
    return out;
  }
}

export interface CloudDownloadResult {
  sha256: string;
  deleted: boolean;
  retentionMode: string;
}

export async function downloadFileFromCloud(params: {
  transferId: string;
  totalBytes: number;
  encryptionKey: CryptoKey;
  writer: DiskFileWriter;
  onProgress: (progress: TransferProgress) => void;
  signal?: AbortSignal;
}): Promise<CloudDownloadResult> {
  const { transferId, totalBytes, encryptionKey, writer, onProgress, signal } = params;

  const { url, signedUrl, urls, download_secret } =
    await invokeEdgeFunction<R2DownloadUrlResponse>(
      'r2-download-url',
      { transfer_id: transferId },
      signal
    );

  const singleUrl = url ?? signedUrl;
  const downloadUrls = urls && urls.length > 0 ? urls : singleUrl ? [singleUrl] : [];

  if (downloadUrls.length === 0 || !download_secret) {
    throw new Error('r2-download-url did not return a valid URL and download_secret.');
  }

  const buffer = new RollingByteBuffer();
  const hasher = new IncrementalSha256();
  const startedAt = performance.now();

  let baseIv: Uint8Array<ArrayBuffer> | null = null;
  let bytesWritten = 0;

  try {
    for (const partUrl of downloadUrls) {
      const response = await fetch(partUrl, { signal });
      if (!response.ok || !response.body) {
        throw new Error(`Cloud download failed with status ${response.status}`);
      }

      const reader = response.body.getReader();

      while (true) {
        const { value, done } = await reader.read();
        if (value) {
          buffer.append(value);
        }

        if (!baseIv && buffer.available >= STREAM_HEADER_BYTES) {
          const headerBytes = buffer.consume(STREAM_HEADER_BYTES);
          const header = decodeStreamHeader(headerBytes);
          baseIv = header.baseIv;
        }

        while (baseIv && buffer.available >= CHUNK_FRAME_HEADER_BYTES) {
          const frameHeader = buffer.peek(CHUNK_FRAME_HEADER_BYTES);
          const view = new DataView(
            frameHeader.buffer,
            frameHeader.byteOffset,
            frameHeader.byteLength
          );
          const chunkIndex = view.getUint32(0, false);
          const ciphertextLen = view.getUint32(4, false);

          if (buffer.available < CHUNK_FRAME_HEADER_BYTES + ciphertextLen) {
            break;
          }

          buffer.consume(CHUNK_FRAME_HEADER_BYTES);
          const ciphertext = buffer.consume(ciphertextLen);
          const plaintext = await decryptChunk(encryptionKey, baseIv, chunkIndex, ciphertext);
          hasher.update(plaintext);
          await writer.write(plaintext);

          bytesWritten += plaintext.byteLength;
          const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.05);
          onProgress({
            bytesTransferred: bytesWritten,
            totalBytes,
            speedBytesPerSec: bytesWritten / elapsedSec,
          });
        }

        if (done) {
          break;
        }
      }
    }

    if (!baseIv || buffer.available > 0) {
      throw new Error('Cloud stream ended unexpectedly with incomplete encrypted frame.');
    }

    // Flush and close the disk stream BEFORE calling burn-after-download
    await writer.close();
  } catch (err) {
    await writer.abort().catch(() => {});
    throw err;
  }

  const completeRes = await invokeEdgeFunction<{
    deleted?: boolean;
    retention_mode?: string;
  }>('complete-transfer', {
    transfer_id: transferId,
    download_secret,
    action: 'downloaded',
  });

  return {
    sha256: hasher.hex(),
    deleted: completeRes?.deleted ?? true,
    retentionMode: completeRes?.retention_mode ?? 'burn_after_download',
  };
}
