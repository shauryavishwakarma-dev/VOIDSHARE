/**
 * Zero-RAM Receiver Disk Writer.
 *
 * Primary: File System Access API (`window.showSaveFilePicker`) streaming
 * directly to `FileSystemWritableFileStream`.
 *
 * Fallback (Firefox / Safari): Chunked IndexedDB store that persists chunks
 * off the JS heap and assembles a Blob download on `close()`, or direct Blob
 * array if IndexedDB is blocked (e.g. strict private mode).
 */

export const LARGE_FILE_FALLBACK_WARNING_BYTES = 500 * 1024 * 1024; // 500 MB

export class SaveCancelledError extends Error {
  constructor(message = 'Save dialog was cancelled by the user.') {
    super(message);
    this.name = 'SaveCancelledError';
  }
}

export interface DiskFileWriter {
  readonly mode: 'fs-access' | 'indexeddb' | 'blob';
  write(chunk: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface FileSystemWritableFileStreamLike {
  write(data: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface FileSystemFileHandleLike {
  createWritable(): Promise<FileSystemWritableFileStreamLike>;
}

interface WindowWithFilePicker extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
  }) => Promise<FileSystemFileHandleLike>;
}

export function supportsFileSystemAccess(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as WindowWithFilePicker).showSaveFilePicker === 'function'
  );
}

class FileSystemAccessWriter implements DiskFileWriter {
  readonly mode = 'fs-access' as const;
  private readonly writable: FileSystemWritableFileStreamLike;

  constructor(writable: FileSystemWritableFileStreamLike) {
    this.writable = writable;
  }

  async write(chunk: Uint8Array<ArrayBuffer>): Promise<void> {
    await this.writable.write(chunk);
  }

  async close(): Promise<void> {
    await this.writable.close();
  }

  async abort(): Promise<void> {
    await this.writable.abort();
  }
}

const IDB_DB_NAME = 'voidshare_chunk_buffer';
const IDB_STORE_NAME = 'chunks';

function openChunkDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        db.createObjectStore(IDB_STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB.'));
  });
}

function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 60_000);
}

class IndexedDbFallbackWriter implements DiskFileWriter {
  readonly mode = 'indexeddb' as const;
  private readonly db: IDBDatabase;
  private readonly sessionKey: string;
  private readonly fileName: string;
  private readonly mimeType: string;
  private seq = 0;

  constructor(db: IDBDatabase, fileName: string, mimeType: string) {
    this.db = db;
    this.sessionKey = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    this.fileName = fileName;
    this.mimeType = mimeType;
  }

  async write(chunk: Uint8Array<ArrayBuffer>): Promise<void> {
    const idx = this.seq++;
    const key = `${this.sessionKey}:${String(idx).padStart(10, '0')}`;
    const copy = new Uint8Array(chunk);
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.transaction(IDB_STORE_NAME, 'readwrite');
      tx.objectStore(IDB_STORE_NAME).put({ key, session: this.sessionKey, data: copy.buffer });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed.'));
    });
  }

  async close(): Promise<void> {
    const parts: ArrayBuffer[] = [];
    for (let i = 0; i < this.seq; i++) {
      const key = `${this.sessionKey}:${String(i).padStart(10, '0')}`;
      const record = await new Promise<{ data: ArrayBuffer } | undefined>((resolve, reject) => {
        const tx = this.db.transaction(IDB_STORE_NAME, 'readonly');
        const req = tx.objectStore(IDB_STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result as { data: ArrayBuffer } | undefined);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed.'));
      });
      if (record?.data) {
        parts.push(record.data);
      }
    }

    const blob = new Blob(parts, { type: this.mimeType || 'application/octet-stream' });
    triggerBrowserDownload(blob, this.fileName);
    await this.cleanup();
  }

  async abort(): Promise<void> {
    await this.cleanup();
  }

  private async cleanup(): Promise<void> {
    const count = this.seq;
    await new Promise<void>((resolve) => {
      const tx = this.db.transaction(IDB_STORE_NAME, 'readwrite');
      const store = tx.objectStore(IDB_STORE_NAME);
      for (let i = 0; i < count; i++) {
        store.delete(`${this.sessionKey}:${String(i).padStart(10, '0')}`);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    this.db.close();
  }
}

class BlobFallbackWriter implements DiskFileWriter {
  readonly mode = 'blob' as const;
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  private readonly fileName: string;
  private readonly mimeType: string;

  constructor(fileName: string, mimeType: string) {
    this.fileName = fileName;
    this.mimeType = mimeType;
  }

  async write(chunk: Uint8Array<ArrayBuffer>): Promise<void> {
    this.chunks.push(new Uint8Array(chunk));
  }

  async close(): Promise<void> {
    const blob = new Blob(this.chunks, {
      type: this.mimeType || 'application/octet-stream',
    });
    this.chunks = [];
    triggerBrowserDownload(blob, this.fileName);
  }

  async abort(): Promise<void> {
    this.chunks = [];
  }
}

/**
 * Opens a disk writer. Must be called from a user gesture (click) when
 * `showSaveFilePicker` is supported so the browser permits the save dialog.
 */
export async function createDiskFileWriter(
  fileName: string,
  mimeType = 'application/octet-stream'
): Promise<DiskFileWriter> {
  const win = window as WindowWithFilePicker;
  if (typeof win.showSaveFilePicker === 'function') {
    try {
      const handle = await win.showSaveFilePicker({ suggestedName: fileName });
      const writable = await handle.createWritable();
      return new FileSystemAccessWriter(writable);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new SaveCancelledError();
      }
      throw err;
    }
  }

  try {
    const db = await openChunkDb();
    return new IndexedDbFallbackWriter(db, fileName, mimeType);
  } catch {
    return new BlobFallbackWriter(fileName, mimeType);
  }
}
