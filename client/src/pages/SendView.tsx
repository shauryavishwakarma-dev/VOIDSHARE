import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CloudUpload,
  Copy,
  File as FileIcon,
  Laptop,
  Radio,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import { abortCloudUpload, uploadFileToCloud } from '../lib/cloudFallback';
import { exportKeyToBase64Url, generateEncryptionKey } from '../lib/crypto';
import { formatBytes, formatEta, formatSpeed, shortHash } from '../lib/format';
import {
  MAX_CLOUD_BYTES,
  createTransferRecord,
  isSupabaseConfigured,
} from '../lib/supabase';
import {
  createP2PSenderSession,
  type P2PSenderSession,
  type SenderConnectionStatus,
  type TransferProgress,
} from '../lib/webrtc';

type CloudState = 'idle' | 'uploading' | 'saved' | 'aborted' | 'error';

export function SendView() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const p2pSessionRef = useRef<P2PSenderSession | null>(null);
  const cloudAbortRef = useRef<AbortController | null>(null);
  const cloudStateRef = useRef<CloudState>('idle');

  const [isDragging, setIsDragging] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [keyFingerprint, setKeyFingerprint] = useState<string>('');
  const [transferId, setTransferId] = useState<string | null>(null);
  const [senderSecret, setSenderSecret] = useState<string | null>(null);
  const [encryptionKey, setEncryptionKey] = useState<CryptoKey | null>(null);

  const [initError, setInitError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [p2pStatus, setP2pStatus] = useState<SenderConnectionStatus>('waiting');
  const [p2pDetail, setP2pDetail] = useState<string | undefined>(undefined);
  const [p2pProgress, setP2pProgress] = useState<TransferProgress | null>(null);

  const [cloudState, setCloudState] = useState<CloudState>('idle');
  const [cloudProgress, setCloudProgress] = useState<TransferProgress | null>(null);
  const [cloudError, setCloudError] = useState<string | null>(null);

  const updateCloudState = (next: CloudState) => {
    cloudStateRef.current = next;
    setCloudState(next);
  };

  const teardownSession = useCallback(async () => {
    if (cloudAbortRef.current) {
      cloudAbortRef.current.abort();
      cloudAbortRef.current = null;
    }
    if (p2pSessionRef.current) {
      await p2pSessionRef.current.destroy();
      p2pSessionRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      void teardownSession();
    };
  }, [teardownSession]);

  const handleFileSelect = async (file: File) => {
    await teardownSession();

    setSelectedFile(file);
    setShareUrl(null);
    setTransferId(null);
    setSenderSecret(null);
    setEncryptionKey(null);
    setInitError(null);
    setCopied(false);
    setP2pStatus('waiting');
    setP2pDetail(undefined);
    setP2pProgress(null);
    updateCloudState('idle');
    setCloudProgress(null);
    setCloudError(null);

    if (!isSupabaseConfigured) {
      setInitError(
        'Missing Supabase configuration. Copy .env.example to .env and set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.'
      );
      return;
    }

    try {
      const key = await generateEncryptionKey();
      const keyBase64Url = await exportKeyToBase64Url(key);
      const { transferId: id, senderSecret: secret } = await createTransferRecord({
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type,
      });

      const url = `${window.location.origin}/d/${id}#k=${keyBase64Url}`;

      setEncryptionKey(key);
      setKeyFingerprint(shortHash(keyBase64Url, 6, 4));
      setTransferId(id);
      setSenderSecret(secret);
      setShareUrl(url);

      const session = createP2PSenderSession({
        transferId: id,
        file,
        encryptionKey: key,
        onStatusChange: (status, detail) => {
          setP2pStatus(status);
          setP2pDetail(detail);
        },
        onProgress: (progress) => {
          setP2pProgress(progress);
        },
        onComplete: () => {
          // If P2P finishes while a cloud upload is in progress, abort the R2 upload cleanly
          if (cloudStateRef.current === 'uploading') {
            cloudAbortRef.current?.abort();
            updateCloudState('aborted');
            void abortCloudUpload({ transferId: id, senderSecret: secret }).catch(() => {});
          }
        },
      });

      p2pSessionRef.current = session;
    } catch (err) {
      setInitError(err instanceof Error ? err.message : 'Failed to initialize transfer.');
    }
  };

  const handleCopy = async () => {
    if (!shareUrl) return;
    await navigator.clipboard.writeText(shareUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleSaveToCloud = async () => {
    if (!selectedFile || !transferId || !senderSecret || !encryptionKey) return;
    if (selectedFile.size > MAX_CLOUD_BYTES) return;

    const controller = new AbortController();
    cloudAbortRef.current = controller;
    updateCloudState('uploading');
    setCloudError(null);
    setCloudProgress({ bytesTransferred: 0, totalBytes: selectedFile.size, speedBytesPerSec: 0 });

    try {
      await uploadFileToCloud({
        transferId,
        senderSecret,
        file: selectedFile,
        encryptionKey,
        signal: controller.signal,
        onProgress: (progress) => setCloudProgress(progress),
        onCompleteBroadcast: async () => {
          await p2pSessionRef.current?.broadcastModeSwitched('cloud_ready');
        },
      });
      updateCloudState('saved');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      updateCloudState('error');
      setCloudError(err instanceof Error ? err.message : 'Cloud upload failed.');
    }
  };

  const handleReset = async () => {
    await teardownSession();
    setSelectedFile(null);
    setShareUrl(null);
    setTransferId(null);
    setSenderSecret(null);
    setEncryptionKey(null);
    setInitError(null);
    setP2pProgress(null);
    updateCloudState('idle');
    setCloudProgress(null);
    setCloudError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const cloudDisabledBySize = selectedFile ? selectedFile.size > MAX_CLOUD_BYTES : false;

  const p2pPct = p2pProgress
    ? Math.min(100, (p2pProgress.bytesTransferred / Math.max(1, p2pProgress.totalBytes)) * 100)
    : 0;

  const cloudPct = cloudProgress
    ? Math.min(
        100,
        (cloudProgress.bytesTransferred / Math.max(1, cloudProgress.totalBytes)) * 100
      )
    : 0;

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-xl font-medium tracking-tight text-white">
          Direct encrypted transfer
        </h1>
        <p className="text-sm text-[#A3A3A3]">
          Stream any file size peer-to-peer with zero server storage. Encryption keys live
          exclusively in the URL hash.
        </p>
      </div>

      {!selectedFile ? (
        <div
          role="button"
          tabIndex={0}
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            const dropped = e.dataTransfer.files?.[0];
            if (dropped) void handleFileSelect(dropped);
          }}
          className={`border border-dashed p-12 text-center cursor-pointer transition-colors ${
            isDragging
              ? 'border-white bg-[#171717]'
              : 'border-[#262626] bg-[#0A0A0A] hover:border-[#525252] hover:bg-[#111111]'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleFileSelect(file);
            }}
          />
          <div className="mx-auto mb-4 flex h-11 w-11 items-center justify-center border border-[#262626] bg-black">
            <Upload className="h-5 w-5 text-white" />
          </div>
          <p className="text-sm font-medium text-white">
            Drop a file here, or click to select
          </p>
          <p className="mt-1.5 font-mono text-xs text-[#737373]">
            UNLIMITED P2P STREAMING · CLOUD FALLBACK UP TO {formatBytes(MAX_CLOUD_BYTES, 0)}
          </p>
        </div>
      ) : (
        <div className="border border-[#262626] bg-[#0A0A0A] divide-y divide-[#262626]">
          {/* File header */}
          <div className="p-5 flex items-start justify-between gap-4">
            <div className="flex items-start gap-3 min-w-0">
              <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center border border-[#262626] bg-black">
                <FileIcon className="h-4 w-4 text-white" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-medium text-white truncate">{selectedFile.name}</p>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-[#737373]">
                  <span>{formatBytes(selectedFile.size)}</span>
                  {keyFingerprint && <span>KEY #{keyFingerprint}</span>}
                  {transferId && <span>ID {shortHash(transferId, 6, 4)}</span>}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void handleReset()}
              className="p-1.5 text-[#737373] hover:text-white border border-transparent hover:border-[#262626] transition-colors"
              title="Cancel transfer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {initError && (
            <div className="p-5 bg-[#111111] text-xs font-mono text-white">
              <span className="text-[#A3A3A3]">ERROR // </span>
              {initError}
            </div>
          )}

          {/* Share link */}
          {shareUrl && (
            <div className="p-5 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[11px] uppercase tracking-wider text-[#737373]">
                  Shareable E2EE Link
                </span>
                <span className="font-mono text-[11px] text-[#737373]">
                  #k= stays in browser
                </span>
              </div>
              <div className="flex items-stretch gap-2">
                <input
                  type="text"
                  readOnly
                  value={shareUrl}
                  onFocus={(e) => e.currentTarget.select()}
                  className="flex-1 bg-black border border-[#262626] px-3 py-2 font-mono text-xs text-white focus:outline-none focus:border-white"
                />
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="px-4 py-2 bg-white text-black font-mono text-xs font-medium hover:bg-[#E5E5E5] transition-colors inline-flex items-center gap-1.5 shrink-0"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      COPIED
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      COPY
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* Live P2P Status & Progress */}
          {shareUrl && (
            <div className="p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Radio
                    className={`h-3.5 w-3.5 ${
                      p2pStatus === 'transferring' || p2pStatus === 'completed'
                        ? 'text-white'
                        : 'text-[#737373]'
                    }`}
                  />
                  <span className="font-mono text-xs uppercase tracking-wider text-white">
                    {p2pStatus === 'waiting' && 'LIVE P2P // WAITING FOR PEER'}
                    {p2pStatus === 'peer_detected' && 'LIVE P2P // PEER DETECTED'}
                    {p2pStatus === 'connecting' && 'LIVE P2P // NEGOTIATING WEBRTC'}
                    {p2pStatus === 'transferring' && 'LIVE P2P // STREAMING'}
                    {p2pStatus === 'completed' && 'LIVE P2P // TRANSFER COMPLETE'}
                    {p2pStatus === 'error' && 'LIVE P2P // ERROR'}
                  </span>
                </div>
                {p2pProgress && (
                  <span className="font-mono text-xs text-white">
                    {p2pPct.toFixed(1)}%
                  </span>
                )}
              </div>

              {p2pDetail && (
                <p className="font-mono text-xs text-[#A3A3A3]">{p2pDetail}</p>
              )}

              {p2pProgress && (
                <div className="space-y-2">
                  <div className="h-1.5 w-full bg-[#171717] overflow-hidden">
                    <div
                      className="h-full bg-white transition-all duration-150"
                      style={{ width: `${p2pPct}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between font-mono text-xs text-[#A3A3A3]">
                    <span>
                      {formatBytes(p2pProgress.bytesTransferred)} /{' '}
                      {formatBytes(p2pProgress.totalBytes)}
                    </span>
                    <div className="flex items-center gap-4">
                      <span>{formatSpeed(p2pProgress.speedBytesPerSec)}</span>
                      <span>
                        ETA{' '}
                        {formatEta(
                          p2pProgress.totalBytes - p2pProgress.bytesTransferred,
                          p2pProgress.speedBytesPerSec
                        )}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Cloud Fallback Section */}
          {shareUrl && p2pStatus !== 'completed' && (
            <div className="p-5 bg-[#0A0A0A] space-y-3">
              {cloudState === 'idle' && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-xs font-medium text-white">
                      <Laptop className="h-3.5 w-3.5 text-[#A3A3A3]" />
                      Need to close your laptop?
                    </div>
                    <p className="text-xs text-[#737373]">
                      {cloudDisabledBySize
                        ? `Disabled: file exceeds ${formatBytes(MAX_CLOUD_BYTES, 0)} cloud limit.`
                        : 'Encrypt & buffer to R2 cloud storage. Auto-deletes after download.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={cloudDisabledBySize}
                    onClick={() => void handleSaveToCloud()}
                    className={`px-4 py-2 font-mono text-xs border transition-colors inline-flex items-center justify-center gap-2 shrink-0 ${
                      cloudDisabledBySize
                        ? 'border-[#262626] bg-[#111111] text-[#525252] cursor-not-allowed'
                        : 'border-[#262626] bg-[#171717] text-white hover:bg-white hover:text-black'
                    }`}
                  >
                    <CloudUpload className="h-3.5 w-3.5" />
                    Closing your laptop? Save to Cloud
                  </button>
                </div>
              )}

              {cloudState === 'uploading' && cloudProgress && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs uppercase tracking-wider text-white">
                      CLOUD FALLBACK // ENCRYPTING & UPLOADING TO R2
                    </span>
                    <span className="font-mono text-xs text-white">
                      {cloudPct.toFixed(1)}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full bg-[#171717] overflow-hidden">
                    <div
                      className="h-full bg-white transition-all duration-150"
                      style={{ width: `${cloudPct}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between font-mono text-xs text-[#A3A3A3]">
                    <span>
                      {formatBytes(cloudProgress.bytesTransferred)} /{' '}
                      {formatBytes(cloudProgress.totalBytes)}
                    </span>
                    <span>{formatSpeed(cloudProgress.speedBytesPerSec)}</span>
                  </div>
                </div>
              )}

              {cloudState === 'saved' && (
                <div className="flex items-start gap-3 border border-[#262626] bg-black p-4">
                  <ShieldCheck className="h-4 w-4 text-white shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-white">
                      Saved to Cloud. Safe to close your laptop. Auto-deletes after download.
                    </p>
                    <p className="font-mono text-[11px] text-[#737373]">
                      Receiver will automatically stream & decrypt from R2 using the same link.
                    </p>
                  </div>
                </div>
              )}

              {cloudState === 'aborted' && (
                <p className="font-mono text-xs text-[#A3A3A3]">
                  Cloud upload aborted cleanly — P2P transfer completed first.
                </p>
              )}

              {cloudState === 'error' && (
                <div className="space-y-2">
                  <p className="font-mono text-xs text-white">
                    CLOUD ERROR // {cloudError}
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleSaveToCloud()}
                    className="px-3 py-1.5 font-mono text-xs border border-[#262626] bg-[#171717] hover:bg-white hover:text-black transition-colors"
                  >
                    RETRY CLOUD UPLOAD
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
