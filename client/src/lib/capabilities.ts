const IN_APP_BROWSER_REGEX =
  /Instagram|WhatsApp|FBAN|FBAV|FB_IAB|LinkedInApp|Messenger|Snapchat|BytedanceWebview|TikTok|musical_ly/i;

export function detectInAppBrowser(
  userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''
): boolean {
  return IN_APP_BROWSER_REGEX.test(userAgent);
}

export function hasWebCryptoSubtle(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.crypto !== 'undefined' &&
    typeof window.crypto.subtle !== 'undefined'
  );
}

const SHARE_DB_NAME = 'voidshare_share_target';
const SHARE_STORE_NAME = 'pending_files';

export async function consumePendingSharedFiles(): Promise<File[]> {
  if (typeof indexedDB === 'undefined') return [];
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(SHARE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(SHARE_STORE_NAME)) {
          database.createObjectStore(SHARE_STORE_NAME, { autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    const files = await new Promise<File[]>((resolve, reject) => {
      const tx = db.transaction(SHARE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SHARE_STORE_NAME);
      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const result = (getAllReq.result as unknown[]).filter(
          (item): item is File => item instanceof File
        );
        store.clear();
        resolve(result);
      };
      getAllReq.onerror = () => reject(getAllReq.error);
    });

    db.close();
    return files;
  } catch {
    return [];
  }
}
