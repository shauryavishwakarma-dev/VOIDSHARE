/**
 * Client-side End-to-End Encryption (AES-256-GCM) for streaming chunks.
 *
 * - Key: 256-bit AES-GCM raw key, exported as unpadded base64url and placed
 *   strictly in the URL hash fragment (#k=...), never sent to any backend.
 * - Per-chunk IV (12 bytes): 8-byte random baseIv || 4-byte big-endian chunkIndex.
 * - Cloud stream framing:
 *   Header (16 bytes): [4B magic "FT01"][8B baseIv][4B uint32 chunkSize]
 *   Chunk frame:       [4B uint32 chunkIndex][4B uint32 ciphertextLen][ciphertext]
 */

export const CHUNK_SIZE = 64 * 1024; // 64 KB
export const BASE_IV_BYTES = 8;
export const STREAM_MAGIC = new Uint8Array([0x46, 0x54, 0x30, 0x31]); // "FT01"
export const STREAM_HEADER_BYTES = 16;
export const CHUNK_FRAME_HEADER_BYTES = 8;

export async function generateEncryptionKey(): Promise<CryptoKey> {
  return window.crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function exportKeyToBase64Url(key: CryptoKey): Promise<string> {
  const raw = await window.crypto.subtle.exportKey('raw', key);
  return base64UrlEncode(new Uint8Array(raw));
}

export async function importKeyFromBase64Url(base64url: string): Promise<CryptoKey> {
  if (!base64url || !/^[A-Za-z0-9_-]+$/.test(base64url)) {
    throw new Error('Invalid encryption key format in URL hash.');
  }
  const raw = base64UrlDecode(base64url);
  if (raw.byteLength !== 32) {
    throw new Error('Encryption key must be 256 bits (32 bytes).');
  }
  return window.crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
}

export function generateBaseIv(): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(BASE_IV_BYTES);
  window.crypto.getRandomValues(iv);
  return iv;
}

export function deriveChunkIv(
  baseIv: Uint8Array,
  chunkIndex: number
): Uint8Array<ArrayBuffer> {
  if (baseIv.byteLength !== BASE_IV_BYTES) {
    throw new Error(`baseIv must be ${BASE_IV_BYTES} bytes.`);
  }
  const iv = new Uint8Array(12);
  iv.set(baseIv, 0);
  const view = new DataView(iv.buffer);
  view.setUint32(8, chunkIndex >>> 0, false);
  return iv;
}

export async function encryptChunk(
  key: CryptoKey,
  baseIv: Uint8Array,
  chunkIndex: number,
  plaintext: ArrayBuffer | Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = deriveChunkIv(baseIv, chunkIndex);
  const ciphertext = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext
  );
  return new Uint8Array(ciphertext);
}

export async function decryptChunk(
  key: CryptoKey,
  baseIv: Uint8Array,
  chunkIndex: number,
  ciphertext: ArrayBuffer | Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = deriveChunkIv(baseIv, chunkIndex);
  const plaintext = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );
  return new Uint8Array(plaintext);
}

export function encodeStreamHeader(
  baseIv: Uint8Array,
  chunkSize: number = CHUNK_SIZE
): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(STREAM_HEADER_BYTES);
  header.set(STREAM_MAGIC, 0);
  header.set(baseIv, 4);
  const view = new DataView(header.buffer);
  view.setUint32(12, chunkSize >>> 0, false);
  return header;
}

export function decodeStreamHeader(header: Uint8Array): {
  baseIv: Uint8Array<ArrayBuffer>;
  chunkSize: number;
} {
  if (header.byteLength < STREAM_HEADER_BYTES) {
    throw new Error('Incomplete encrypted stream header.');
  }
  for (let i = 0; i < 4; i++) {
    if (header[i] !== STREAM_MAGIC[i]) {
      throw new Error('Invalid encrypted stream header magic.');
    }
  }
  const baseIv = new Uint8Array(BASE_IV_BYTES);
  baseIv.set(header.subarray(4, 12));
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const chunkSize = view.getUint32(12, false);
  return { baseIv, chunkSize };
}

export function frameEncryptedChunk(
  chunkIndex: number,
  ciphertext: Uint8Array
): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(CHUNK_FRAME_HEADER_BYTES + ciphertext.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, chunkIndex >>> 0, false);
  view.setUint32(4, ciphertext.byteLength >>> 0, false);
  frame.set(ciphertext, CHUNK_FRAME_HEADER_BYTES);
  return frame;
}

export function parseHashKey(hash: string = window.location.hash): string | null {
  if (!hash) return null;
  const cleaned = hash.startsWith('#') ? hash.slice(1) : hash;
  const params = new URLSearchParams(cleaned);
  const k = params.get('k');
  return k && k.trim().length > 0 ? k.trim() : null;
}

export const PBKDF2_ITERATIONS = 120_000;

export function generatePassphraseSalt(): string {
  const salt = new Uint8Array(16);
  window.crypto.getRandomValues(salt);
  return base64UrlEncode(salt);
}

/**
 * Combines the URL-hash key material with a user passphrase via PBKDF2-SHA256
 * (>= 100,000 iterations) to derive the final AES-256-GCM encryption/decryption key.
 */
export async function derivePassphraseKey(
  urlKeyBase64Url: string,
  passphrase: string,
  saltBase64Url: string
): Promise<CryptoKey> {
  const urlKeyBytes = base64UrlDecode(urlKeyBase64Url);
  const passBytes = new TextEncoder().encode(passphrase);
  const combined = new Uint8Array(urlKeyBytes.byteLength + passBytes.byteLength);
  combined.set(urlKeyBytes, 0);
  combined.set(passBytes, urlKeyBytes.byteLength);

  const keyMaterial = await window.crypto.subtle.importKey(
    'raw',
    combined,
    'PBKDF2',
    false,
    ['deriveKey']
  );

  const salt = base64UrlDecode(saltBase64Url);
  return window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export interface TransferManifest {
  files: { name: string; size: number }[];
  sha256: string;
}

export async function encryptManifest(
  key: CryptoKey,
  manifest: TransferManifest
): Promise<string> {
  const iv = new Uint8Array(12);
  window.crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(JSON.stringify(manifest));
  const ciphertext = new Uint8Array(
    await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
  );
  const combined = new Uint8Array(12 + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(ciphertext, 12);
  return base64UrlEncode(combined);
}

export async function decryptManifest(
  key: CryptoKey,
  encoded: string
): Promise<TransferManifest> {
  const combined = base64UrlDecode(encoded);
  if (combined.byteLength <= 12) {
    throw new Error('Malformed encrypted manifest.');
  }
  const iv = new Uint8Array(combined.subarray(0, 12));
  const ciphertext = new Uint8Array(combined.subarray(12));
  const plaintext = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as TransferManifest;
}
