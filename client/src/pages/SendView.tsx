import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CloudUpload,
  Copy,
  File as FileIcon,
  KeyRound,
  Laptop,
  Radio,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { consumePendingSharedFiles } from '../lib/capabilities';
import { abortCloudUpload, uploadFileToCloud } from '../lib/cloudFallback';
import {
  derivePassphraseKey,
  encryptManifest,
  exportKeyToBase64Url,
  generateEncryptionKey,
  generatePassphraseSalt,
} from '../lib/crypto';
import { formatBytes, formatEta, formatSpeed, shortHash } from '../lib/format';
import { computeFileSha256, shortSha256 } from '../lib/sha256';
import {
  MAX_CLOUD_BYTES,
  createTransferRecord,
  isSupabaseConfigured,
  type RetentionMode,
} from '../lib/supabase';
import { acquireWakeLock } from '../lib/wakeLock';
import {
  createP2PSenderSession,
  type P2PConnectionType,
  type P2PSenderSession,
  type SenderConnectionStatus,
  type TransferProgress,
} from '../lib/webrtc';
import { bundleFilesToZip } from '../lib/zipBundle';

type CloudState = 'idle' | 'uploading' | 'saved' | 'aborted' | 'error';

interface SendViewProps {
  onNavigate?: (pathWithHash: string) => void;
}

export function SendView({ onNavigate }: SendViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const p2pSessionRef = useRef<P2PSenderSession | null>(null);
  const cloudAbortRef = useRef<AbortController | null>(null);
  const cloudStateRef = useRef<CloudState>('idle');
  const wakeLockReleaseRef = useRef<(() => Promise<void>) | null>(null);
  const dragDepthRef = useRef(0);

  const [isDragging, setIsDragging] = useState(false);
  const [isBundling, setIsBundling] = useState(false);
  const [isPreparingLink, setIsPreparingLink] = useState(false);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [manifestFiles, setManifestFiles] = useState<{ name: string; size: number }[]>([]);
  const [retentionMode, setRetentionMode] = useState<RetentionMode>('burn_after_download');
  const [showPassphraseInput, setShowPassphraseInput] = useState(false);
  const [passphrase, setPassphrase] = useState('');

  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [keyFingerprint, setKeyFingerprint] = useState<string>('');
  const [fileSha256, setFileSha256] = useState<string | null>(null);
  const [transferId, setTransferId] = useState<string | null>(null);
  const [senderSecret, setSenderSecret] = useState<string | null>(null);
  const [encryptionKey, setEncryptionKey] = useState<CryptoKey | null>(null);

  const [initError, setInitError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [p2pStatus, setP2pStatus] = useState<SenderConnectionStatus>('waiting');
  const [p2pConnectionType, setP2pConnectionType] = useState<P2PConnectionType | null>(null);
  const [p2pDetail, setP2pDetail] = useState<string | undefined>(undefined);
  const [p2pProgress, setP2pProgress] = useState<TransferProgress | null>(null);

  const [cloudState, setCloudState] = useState<CloudState>('idle');
  const [cloudProgress, setCloudProgress] = useState<TransferProgress | null>(null);
  const [cloudError, setCloudError] = useState<string | null>(null);

  const [receiveInput, setReceiveInput] = useState('');
  const [receiveError, setReceiveError] = useState<string | null>(null);

  const updateCloudState = (next: CloudState) => {
    cloudStateRef.current = next;
    setCloudState(next);
  };

  const releaseWakeLock = useCallback(async () => {
    if (wakeLockReleaseRef.current) {
      await wakeLockReleaseRef.current();
      wakeLockReleaseRef.current = null;
    }
  }, []);

  const teardownSession = useCallback(async () => {
    await releaseWakeLock();
    if (cloudAbortRef.current) {
      cloudAbortRef.current.abort();
      cloudAbortRef.current = null;
    }
    if (p2pSessionRef.current) {
      await p2pSessionRef.current.destroy();
      p2pSessionRef.current = null;
    }
  }, [releaseWakeLock]);

  useEffect(() => {
    return () => {
      void teardownSession();
    };
  }, [teardownSession]);

  const startCloudUpload = useCallback(
    async (params: {
      file: File;
      transferId: string;
      senderSecret: string;
      encryptionKey: CryptoKey;
    }) => {
      if (params.file.size > MAX_CLOUD_BYTES) return;
      if (cloudStateRef.current === 'uploading' || cloudStateRef.current === 'saved') {
        return;
      }

      const controller = new AbortController();
      cloudAbortRef.current = controller;
      updateCloudState('uploading');
      setCloudError(null);
      setCloudProgress({
        bytesTransferred: 0,
        totalBytes: params.file.size,
        speedBytesPerSec: 0,
      });

      try {
        await uploadFileToCloud({
          transferId: params.transferId,
          senderSecret: params.senderSecret,
          file: params.file,
          encryptionKey: params.encryptionKey,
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
    },
    []
  );

  const handleFilesSelect = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      await teardownSession();

      setShareUrl(null);
      setTransferId(null);
      setSenderSecret(null);
      setEncryptionKey(null);
      setFileSha256(null);
      setInitError(null);
      setCopied(false);
      setRetentionMode('burn_after_download');
      setShowPassphraseInput(false);
      setPassphrase('');
      setP2pStatus('waiting');
      setP2pConnectionType(null);
      setP2pDetail(undefined);
      setP2pProgress(null);
      updateCloudState('idle');
      setCloudProgress(null);
      setCloudError(null);

      const rawManifest = files.map((f) => ({ name: f.name, size: f.size }));
      setManifestFiles(rawManifest);

      let preparedFile: File;
      try {
        if (files.length > 1) {
          setIsBundling(true);
          preparedFile = await bundleFilesToZip(files);
          setIsBundling(false);
        } else {
          preparedFile = files[0];
        }
      } catch (err) {
        setIsBundling(false);
        setInitError(err instanceof Error ? err.message : 'Failed to bundle files.');
        return;
      }

      setSelectedFile(preparedFile);

      if (!isSupabaseConfigured) {
        setInitError(
          'Missing Supabase configuration. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in .env.'
        );
      }
    },
    [teardownSession]
  );

  const handleCreateLink = async () => {
    if (!selectedFile || !isSupabaseConfigured) return;

    setIsPreparingLink(true);
    setInitError(null);

    try {
      const sha256 = await computeFileSha256(selectedFile);
      setFileSha256(sha256);

      const baseKey = await generateEncryptionKey();
      const keyBase64Url = await exportKeyToBase64Url(baseKey);

      const trimmedPass = passphrase.trim();
      let finalKey: CryptoKey = baseKey;
      let salt: string | null = null;

      if (trimmedPass.length > 0) {
        salt = generatePassphraseSalt();
        finalKey = await derivePassphraseKey(keyBase64Url, trimmedPass, salt);
      }

      const encryptedManifest = await encryptManifest(finalKey, {
        files: manifestFiles.length > 0 ? manifestFiles : [{ name: selectedFile.name, size: selectedFile.size }],
        sha256,
      });

      const { transferId: id, senderSecret: secret } = await createTransferRecord({
        fileName: selectedFile.name,
        fileSize: selectedFile.size,
        mimeType: selectedFile.type,
        fileHash: sha256,
        retentionMode,
        passphraseSalt: salt,
        encryptedManifest,
      });

      const url = `${window.location.origin}/d/${id}#k=${keyBase64Url}`;

      setEncryptionKey(finalKey);
      setKeyFingerprint(shortHash(keyBase64Url, 6, 4));
      setTransferId(id);
      setSenderSecret(secret);
      setShareUrl(url);

      const session = createP2PSenderSession({
        transferId: id,
        file: selectedFile,
        encryptionKey: finalKey,
        onStatusChange: (status, detail) => {
          setP2pStatus(status);
          setP2pDetail(detail);
          if (status === 'transferring') {
            void acquireWakeLock().then((release) => {
              wakeLockReleaseRef.current = release;
            });
          } else if (status === 'completed' || status === 'error') {
            void releaseWakeLock();
          }
        },
        onConnectionTypeChange: (type) => {
          setP2pConnectionType(type);
        },
        onProgress: (progress) => {
          setP2pProgress(progress);
        },
        onComplete: () => {
          void releaseWakeLock();
          if (cloudStateRef.current === 'uploading') {
            cloudAbortRef.current?.abort();
            updateCloudState('aborted');
            void abortCloudUpload({ transferId: id, senderSecret: secret }).catch(() => {});
          }
        },
        onCloudFallbackRequested: () => {
          if (
            selectedFile.size <= MAX_CLOUD_BYTES &&
            cloudStateRef.current === 'idle'
          ) {
            setP2pDetail('Direct P2P blocked — automatically uploading to Cloud Fallback...');
            void startCloudUpload({
              file: selectedFile,
              transferId: id,
              senderSecret: secret,
              encryptionKey: finalKey,
            });
          }
        },
      });

      p2pSessionRef.current = session;
    } catch (err) {
      setInitError(err instanceof Error ? err.message : 'Failed to initialize transfer.');
    } finally {
      setIsPreparingLink(false);
    }
  };

  // Web Share Target support (?shared=1)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('shared') === '1') {
      window.history.replaceState({}, '', '/');
      void consumePendingSharedFiles().then((files) => {
        if (files.length > 0) {
          void handleFilesSelect(files);
        }
      });
    }
  }, [handleFilesSelect]);

  // Global Paste-to-Send (Ctrl+V / Cmd+V) when not typing in an input
  useEffect(() => {
    if (selectedFile) return;

    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      const files: File[] = [];
      if (e.clipboardData?.files?.length) {
        for (const f of Array.from(e.clipboardData.files)) {
          files.push(f);
        }
      } else if (e.clipboardData?.items?.length) {
        for (const item of Array.from(e.clipboardData.items)) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }

      if (files.length > 0) {
        e.preventDefault();
        void handleFilesSelect(files);
      }
    };

    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [selectedFile, handleFilesSelect]);

  // Global window drag-and-drop when on the file picker screen
  useEffect(() => {
    if (selectedFile) return;

    const onDragEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setIsDragging(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
    };

    const onDragLeave = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDragging(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDragging(false);
      if (e.dataTransfer?.files?.length) {
        void handleFilesSelect(e.dataTransfer.files);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);

    return () => {
      dragDepthRef.current = 0;
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [selectedFile, handleFilesSelect]);

  const handleCopy = async () => {
    if (!shareUrl) return;
    await navigator.clipboard.writeText(shareUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleSaveToCloud = async () => {
    if (!selectedFile || !transferId || !senderSecret || !encryptionKey) return;
    await startCloudUpload({
      file: selectedFile,
      transferId,
      senderSecret,
      encryptionKey,
    });
  };

  const handleReset = async () => {
    await teardownSession();
    setSelectedFile(null);
    setManifestFiles([]);
    setShareUrl(null);
    setTransferId(null);
    setSenderSecret(null);
    setEncryptionKey(null);
    setFileSha256(null);
    setInitError(null);
    setPassphrase('');
    setShowPassphraseInput(false);
    setRetentionMode('burn_after_download');
    setP2pConnectionType(null);
    setP2pProgress(null);
    updateCloudState('idle');
    setCloudProgress(null);
    setCloudError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleOpenReceive = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = receiveInput.trim();
    if (!raw) {
      setReceiveError('Paste a VoidShare link to open');
      return;
    }

    let pathPart = '';
    let hashPart = '';
    try {
      if (raw.startsWith('http://') || raw.startsWith('https://')) {
        const parsed = new URL(raw);
        pathPart = parsed.pathname;
        hashPart = parsed.hash;
      } else if (raw.startsWith('/d/')) {
        const idx = raw.indexOf('#');
        pathPart = idx >= 0 ? raw.slice(0, idx) : raw;
        hashPart = idx >= 0 ? raw.slice(idx) : '';
      } else if (/^[A-Za-z0-9_-]{6,}(#.*)?$/.test(raw)) {
        const idx = raw.indexOf('#');
        const id = idx >= 0 ? raw.slice(0, idx) : raw;
        pathPart = `/d/${id}`;
        hashPart = idx >= 0 ? raw.slice(idx) : '';
      }
    } catch {
      setReceiveError('Paste a valid VoidShare link (including #k=...)');
      return;
    }

    if (!/^\/d\/[^/]+\/?$/.test(pathPart)) {
      setReceiveError('Paste a valid VoidShare link (including #k=...)');
      return;
    }

    const hashParams = new URLSearchParams(
      hashPart.startsWith('#') ? hashPart.slice(1) : hashPart
    );
    const keyVal = hashParams.get('k');
    if (!keyVal || keyVal.trim().length === 0) {
      setReceiveError('Missing #k= decryption key — paste the full link from the sender');
      return;
    }

    const targetPath = `${pathPart}${hashPart}`;
    if (onNavigate) {
      onNavigate(targetPath);
    } else {
      window.location.href = targetPath;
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

  const connectionBadgeLabel =
    cloudState === 'saved' || cloudState === 'uploading'
      ? 'CLOUD FALLBACK'
      : p2pStatus === 'error'
        ? 'DISCONNECTED'
        : p2pConnectionType === 'turn_relay'
          ? 'TURN RELAY'
          : p2pConnectionType === 'direct_p2p'
            ? 'DIRECT P2P'
            : 'LIVE P2P';

  return (
    <div className="space-y-5">
      {isDragging && !selectedFile && (
        <div className="fixed inset-0 z-40 pointer-events-none border-2 border-white/80 bg-black/30" />
      )}

      <div className="space-y-1.5">
        <h1 className="text-xl font-medium tracking-tight text-white">
          Direct encrypted transfer
        </h1>
        <p className="text-sm text-[#A3A3A3] leading-relaxed">
          Stream peer-to-peer with zero server storage, or switch to temporary encrypted
          cloud fallback up to {formatBytes(MAX_CLOUD_BYTES, 0)}.
        </p>
      </div>

      {!selectedFile ? (
        <div className="space-y-4">
          <div
            role="button"
            tabIndex={0}
            aria-label="Select or drop files to encrypt and share"
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            className={`border border-dashed p-10 sm:p-12 text-center cursor-pointer transition-colors focus:outline-none focus:border-white ${
              isDragging
                ? 'border-white bg-[#171717]'
                : 'border-[#262626] bg-[#0A0A0A] hover:border-[#525252] hover:bg-[#111111]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  void handleFilesSelect(e.target.files);
                }
              }}
            />
            <div className="mx-auto mb-4 flex h-11 w-11 items-center justify-center border border-[#262626] bg-black">
              <Upload className="h-5 w-5 text-white" />
            </div>
            <p className="text-sm font-medium text-white">
              {isBundling
                ? 'Bundling files into encrypted archive...'
                : 'Drop files, paste (Ctrl+V), or click to select'}
            </p>
            <p className="mt-1.5 font-mono text-xs text-[#A3A3A3]">
              UNLIMITED P2P STREAMING · CLOUD FALLBACK UP TO {formatBytes(MAX_CLOUD_BYTES, 0)}
            </p>
          </div>

          <div className="space-y-1.5">
            <form
              onSubmit={handleOpenReceive}
              className={`border bg-[#0A0A0A] p-3 flex flex-col sm:flex-row sm:items-center gap-2.5 transition-colors ${
                receiveError ? 'border-white' : 'border-[#262626]'
              }`}
            >
              <span className="font-mono text-[11px] uppercase tracking-wider text-[#A3A3A3] shrink-0 px-1">
                Receive
              </span>
              <input
                type="text"
                value={receiveInput}
                onChange={(e) => {
                  setReceiveInput(e.target.value);
                  if (receiveError) setReceiveError(null);
                }}
                placeholder="Paste full VoidShare link (including #k=...)"
                aria-label="Paste full VoidShare link (including #k=...)"
                className="flex-1 bg-black border border-[#262626] px-3 py-1.5 font-mono text-xs text-white placeholder:text-[#737373] focus:outline-none focus:border-white"
              />
              <button
                type="submit"
                className="px-3.5 py-1.5 border border-[#262626] bg-[#171717] hover:bg-white hover:text-black font-mono text-xs transition-colors inline-flex items-center justify-center gap-1.5 shrink-0"
              >
                OPEN
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </form>
            {receiveError && (
              <p className="font-mono text-xs text-white px-1" role="alert">
                {receiveError}
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="border border-[#262626] bg-[#0A0A0A] divide-y divide-[#262626]">
          <div className="p-5 flex items-start justify-between gap-4">
            <div className="flex items-start gap-3 min-w-0">
              <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center border border-[#262626] bg-black">
                <FileIcon className="h-4 w-4 text-white" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-medium text-white truncate">{selectedFile.name}</p>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-[#A3A3A3]">
                  <span>{formatBytes(selectedFile.size)}</span>
                  {manifestFiles.length > 1 && <span>{manifestFiles.length} FILES</span>}
                  {keyFingerprint && <span>KEY #{keyFingerprint}</span>}
                  {fileSha256 && <span>SHA-256 · {shortSha256(fileSha256)}</span>}
                  {transferId && <span>ID {shortHash(transferId, 6, 4)}</span>}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {shareUrl && (
                <span className="px-2.5 py-1 border border-[#262626] bg-black font-mono text-[11px] tracking-wider text-white">
                  {connectionBadgeLabel}
                </span>
              )}
              <button
                type="button"
                onClick={() => void handleReset()}
                className="p-1.5 text-[#A3A3A3] hover:text-white border border-transparent hover:border-[#262626] transition-colors"
                title="Cancel transfer"
                aria-label="Cancel transfer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {initError && (
            <div className="p-5 bg-[#111111] text-xs font-mono text-white">
              <span className="text-[#A3A3A3]">ERROR // </span>
              {initError}
            </div>
          )}

          {/* Post-selection controls shown before link creation */}
          {!shareUrl && !initError && (
            <div className="p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <span className="font-mono text-[11px] uppercase tracking-wider text-[#A3A3A3]">
                  Cloud Fallback Retention
                </span>
                <div className="inline-flex border border-[#262626] bg-black p-0.5">
                  <button
                    type="button"
                    onClick={() => setRetentionMode('burn_after_download')}
                    className={`px-3 py-1 font-mono text-[11px] transition-colors ${
                      retentionMode === 'burn_after_download'
                        ? 'bg-white text-black font-medium'
                        : 'text-[#A3A3A3] hover:text-white'
                    }`}
                  >
                    BURN AFTER 1 DOWNLOAD
                  </button>
                  <button
                    type="button"
                    onClick={() => setRetentionMode('24h')}
                    className={`px-3 py-1 font-mono text-[11px] transition-colors ${
                      retentionMode === '24h'
                        ? 'bg-white text-black font-medium'
                        : 'text-[#A3A3A3] hover:text-white'
                    }`}
                  >
                    24 HOURS
                  </button>
                </div>
              </div>

              <div className="space-y-2.5">
                {!showPassphraseInput ? (
                  <button
                    type="button"
                    onClick={() => setShowPassphraseInput(true)}
                    className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#A3A3A3] hover:text-white transition-colors"
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    ADD PASSPHRASE
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    <input
                      type="password"
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                      placeholder="Optional passphrase or PIN..."
                      aria-label="Optional passphrase or PIN"
                      className="flex-1 bg-black border border-[#262626] px-3 py-2 font-mono text-xs text-white placeholder:text-[#737373] focus:outline-none focus:border-white"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setPassphrase('');
                        setShowPassphraseInput(false);
                      }}
                      className="px-3 py-2 border border-[#262626] bg-[#171717] font-mono text-xs text-[#A3A3A3] hover:text-white transition-colors"
                    >
                      REMOVE
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                disabled={isPreparingLink}
                onClick={() => void handleCreateLink()}
                className="w-full py-3 bg-white text-black font-mono text-xs font-medium tracking-wider hover:bg-[#E5E5E5] transition-colors disabled:opacity-60"
              >
                {isPreparingLink
                  ? 'COMPUTING SHA-256 & ENCRYPTING...'
                  : 'GENERATE ENCRYPTED SHARE LINK'}
              </button>
            </div>
          )}

          {shareUrl && (
            <div className="p-5 flex flex-col sm:flex-row sm:items-center gap-4">
              <div className="flex-1 min-w-0 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[11px] uppercase tracking-wider text-[#A3A3A3]">
                    Shareable E2EE Link
                  </span>
                  <span className="font-mono text-[11px] text-[#A3A3A3]">
                    {passphrase.trim() ? 'PBKDF2 + #k=' : '#k= stays in browser'}
                  </span>
                </div>
                <div className="flex items-stretch gap-2">
                  <input
                    type="text"
                    readOnly
                    value={shareUrl}
                    onFocus={(e) => e.currentTarget.select()}
                    aria-label="Shareable E2EE link"
                    className="flex-1 min-w-0 bg-black border border-[#262626] px-3 py-2 font-mono text-xs text-white focus:outline-none focus:border-white"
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
                        COPY LINK
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div
                className="shrink-0 self-start sm:self-center border border-[#262626] bg-black p-2"
                title="Scan on mobile to download"
              >
                <QRCodeSVG
                  value={shareUrl}
                  size={84}
                  bgColor="#000000"
                  fgColor="#FFFFFF"
                  level="M"
                />
              </div>
            </div>
          )}

          {shareUrl && (
            <div className="p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Radio
                    className={`h-3.5 w-3.5 ${
                      p2pStatus === 'transferring' || p2pStatus === 'completed'
                        ? 'text-white'
                        : 'text-[#A3A3A3]'
                    }`}
                  />
                  <span className="font-mono text-xs uppercase tracking-wider text-white">
                    {p2pStatus === 'waiting' && 'WAITING FOR PEER'}
                    {p2pStatus === 'peer_detected' && 'PEER DETECTED'}
                    {p2pStatus === 'connecting' && 'NEGOTIATING WEBRTC'}
                    {p2pStatus === 'transferring' && `${connectionBadgeLabel} // STREAMING`}
                    {p2pStatus === 'completed' && `${connectionBadgeLabel} // TRANSFER COMPLETE`}
                    {p2pStatus === 'error' && 'DISCONNECTED'}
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

          {shareUrl && p2pStatus !== 'completed' && (
            <div className="p-5 bg-[#0A0A0A] space-y-3">
              {cloudState === 'idle' && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-xs font-medium text-white">
                      <Laptop className="h-3.5 w-3.5 text-[#A3A3A3]" />
                      Need to close your laptop?
                    </div>
                    <p className="text-xs text-[#A3A3A3]">
                      {cloudDisabledBySize
                        ? `Disabled: file exceeds ${formatBytes(MAX_CLOUD_BYTES, 0)} cloud limit.`
                        : retentionMode === '24h'
                          ? 'Encrypt & store in cloud for 24 hours.'
                          : 'Encrypt & store temporarily in cloud. Burns after 1 download.'}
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
                      CLOUD FALLBACK // ENCRYPTING & UPLOADING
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
                    <div className="flex items-center gap-4">
                      <span>{formatSpeed(cloudProgress.speedBytesPerSec)}</span>
                      <span>
                        ETA{' '}
                        {formatEta(
                          cloudProgress.totalBytes - cloudProgress.bytesTransferred,
                          cloudProgress.speedBytesPerSec
                        )}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {cloudState === 'saved' && (
                <div className="flex items-start gap-3 border border-[#262626] bg-black p-4">
                  <ShieldCheck className="h-4 w-4 text-white shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-white">
                      {retentionMode === '24h'
                        ? 'Saved to Cloud. Safe to close your laptop. Available for 24 hours.'
                        : 'Saved to Cloud. Safe to close your laptop. Auto-deletes after download.'}
                    </p>
                    <p className="font-mono text-[11px] text-[#A3A3A3]">
                      Receiver will automatically stream & decrypt using the same link.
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
