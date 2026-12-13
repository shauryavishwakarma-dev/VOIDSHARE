import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Download,
  File as FileIcon,
  Radio,
  RefreshCw,
  Trash2,
  WifiOff,
} from 'lucide-react';
import { downloadFileFromCloud } from '../lib/cloudDownload';
import { importKeyFromBase64Url, parseHashKey } from '../lib/crypto';
import {
  LARGE_FILE_FALLBACK_WARNING_BYTES,
  SaveCancelledError,
  createDiskFileWriter,
  supportsFileSystemAccess,
} from '../lib/fileWriter';
import { formatBytes, formatEta, formatSpeed, shortHash } from '../lib/format';
import {
  MAX_CLOUD_BYTES,
  fetchPublicTransfer,
  isSupabaseConfigured,
  type PublicTransfer,
  type TransferMode,
} from '../lib/supabase';
import { acquireWakeLock } from '../lib/wakeLock';
import {
  ModeSwitchedError,
  P2PDisconnectedError,
  createP2PReceiverChannel,
  type P2PConnectionType,
  type P2PFailureReason,
  type P2PReceiverChannel,
  type TransferProgress,
} from '../lib/webrtc';

interface ReceiveViewProps {
  transferId: string;
}

type DownloadPhase =
  | 'loading'
  | 'ready'
  | 'downloading'
  | 'completed_p2p'
  | 'completed_cloud'
  | 'unavailable'
  | 'error';

export function ReceiveView({ transferId }: ReceiveViewProps) {
  const receiverChannelRef = useRef<P2PReceiverChannel | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const wakeLockReleaseRef = useRef<(() => Promise<void>) | null>(null);

  const [phase, setPhase] = useState<DownloadPhase>('loading');
  const [transfer, setTransfer] = useState<PublicTransfer | null>(null);
  const [mode, setMode] = useState<TransferMode>('p2p');
  const [encryptionKey, setEncryptionKey] = useState<CryptoKey | null>(null);
  const [senderOnline, setSenderOnline] = useState(false);

  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [connectionType, setConnectionType] = useState<P2PConnectionType | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [p2pFailureReason, setP2pFailureReason] = useState<P2PFailureReason | null>(null);
  const [fallbackRequested, setFallbackRequested] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const releaseWakeLock = useCallback(async () => {
    if (wakeLockReleaseRef.current) {
      await wakeLockReleaseRef.current();
      wakeLockReleaseRef.current = null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    const init = async () => {
      setPhase('loading');
      setErrorMessage(null);
      setP2pFailureReason(null);
      setFallbackRequested(false);
      setNotice(null);

      const rawKey = parseHashKey(window.location.hash);
      if (!rawKey) {
        setPhase('error');
        setErrorMessage(
          'Missing decryption key (#k=) in URL. Ask the sender for the complete link.'
        );
        return;
      }

      let importedKey: CryptoKey;
      try {
        importedKey = await importKeyFromBase64Url(rawKey);
      } catch (err) {
        setPhase('error');
        setErrorMessage(
          err instanceof Error ? err.message : 'Invalid decryption key in URL hash.'
        );
        return;
      }

      if (!isSupabaseConfigured) {
        setPhase('error');
        setErrorMessage(
          'Missing Supabase configuration. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in .env.'
        );
        return;
      }

      try {
        const record = await fetchPublicTransfer(transferId);
        if (cancelled) return;

        if (!record) {
          setPhase('unavailable');
          return;
        }

        const isExpiredByTime =
          record.expires_at != null && new Date(record.expires_at).getTime() <= Date.now();

        if (record.mode === 'deleted' || record.mode === 'expired' || isExpiredByTime) {
          setTransfer(record);
          setPhase('unavailable');
          return;
        }

        setEncryptionKey(importedKey);
        setTransfer(record);
        setMode(record.mode);
        setPhase('ready');

        if (record.mode === 'p2p' || record.mode === 'cloud_uploading') {
          const channel = createP2PReceiverChannel({
            transferId,
            onSenderPresenceChange: (online) => {
              if (!cancelled) {
                setSenderOnline(online);
                if (online) {
                  setP2pFailureReason((prev) => (prev === 'sender_offline' ? null : prev));
                }
              }
            },
            onModeSwitched: (newMode) => {
              if (!cancelled) {
                setMode(newMode);
                setP2pFailureReason(null);
                setErrorMessage(null);
                if (newMode === 'cloud_ready') {
                  setFallbackRequested(false);
                  setNotice('Cloud Fallback is ready. Click below to download & decrypt.');
                }
              }
            },
          });
          receiverChannelRef.current = channel;
          setSenderOnline(channel.isSenderOnline());
        }
      } catch (err) {
        if (!cancelled) {
          setPhase('error');
          setErrorMessage(
            err instanceof Error ? err.message : 'Failed to load transfer metadata.'
          );
        }
      }
    };

    void init();

    return () => {
      cancelled = true;
      void releaseWakeLock();
      abortControllerRef.current?.abort();
      void receiverChannelRef.current?.destroy();
      receiverChannelRef.current = null;
    };
  }, [transferId, releaseWakeLock]);

  const handleRequestCloudFallback = async () => {
    const channel = receiverChannelRef.current;
    if (!channel || !senderOnline) return;
    setFallbackRequested(true);
    setNotice('Requested Cloud Fallback from sender. Waiting for encrypted upload...');
    await channel.requestCloudFallback();
  };

  const handleDownload = async () => {
    if (!transfer || !encryptionKey) return;

    setErrorMessage(null);
    setP2pFailureReason(null);
    setNotice(null);

    let writer;
    try {
      writer = await createDiskFileWriter(
        transfer.file_name,
        transfer.mime_type || 'application/octet-stream'
      );
    } catch (err) {
      if (err instanceof SaveCancelledError) {
        setNotice('Save dialog cancelled. Click Download when ready.');
        return;
      }
      setPhase('error');
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to open disk file writer.'
      );
      return;
    }

    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    setPhase('downloading');
    setProgress({
      bytesTransferred: 0,
      totalBytes: transfer.file_size,
      speedBytesPerSec: 0,
    });

    wakeLockReleaseRef.current = await acquireWakeLock();

    if (mode === 'cloud_ready') {
      try {
        await downloadFileFromCloud({
          transferId: transfer.id,
          totalBytes: transfer.file_size,
          encryptionKey,
          writer,
          onProgress: setProgress,
          signal: abortController.signal,
        });
        await releaseWakeLock();
        setPhase('completed_cloud');
      } catch (err) {
        await releaseWakeLock();
        if (err instanceof DOMException && err.name === 'AbortError') {
          setPhase('ready');
          return;
        }
        setPhase('error');
        setErrorMessage(err instanceof Error ? err.message : 'Cloud download failed.');
      }
      return;
    }

    const channel = receiverChannelRef.current;
    if (!channel) {
      await writer.abort();
      await releaseWakeLock();
      setPhase('error');
      setErrorMessage('Signaling channel is not connected.');
      return;
    }

    try {
      await channel.startDownload({
        encryptionKey,
        writer,
        onConnectionTypeChange: setConnectionType,
        onProgress: setProgress,
        signal: abortController.signal,
      });
      await releaseWakeLock();
      setPhase('completed_p2p');
    } catch (err) {
      await releaseWakeLock();
      if (err instanceof ModeSwitchedError && err.mode === 'cloud_ready') {
        setMode('cloud_ready');
        setPhase('ready');
        setP2pFailureReason(null);
        setNotice('Sender switched to Cloud Fallback. Click below to download.');
        return;
      }
      if (err instanceof P2PDisconnectedError) {
        setPhase('ready');
        setP2pFailureReason(err.reason);
        setErrorMessage(err.message);

        // Automatically request Cloud Fallback if eligible & sender is online
        if (
          transfer.file_size <= MAX_CLOUD_BYTES &&
          channel.isSenderOnline() &&
          (err.reason === 'timeout' || err.reason === 'nat_blocked')
        ) {
          setFallbackRequested(true);
          setNotice(
            'Direct P2P was blocked by NAT/firewall — automatically requesting Cloud Fallback from sender...'
          );
          void channel.requestCloudFallback();
        }
        return;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        setPhase('ready');
        return;
      }
      setPhase('error');
      setErrorMessage(err instanceof Error ? err.message : 'P2P download failed.');
    }
  };

  const showFallbackWarning =
    transfer != null &&
    !supportsFileSystemAccess() &&
    transfer.file_size > LARGE_FILE_FALLBACK_WARNING_BYTES;

  const pct = progress
    ? Math.min(100, (progress.bytesTransferred / Math.max(1, progress.totalBytes)) * 100)
    : 0;

  if (phase === 'loading') {
    return (
      <div className="border border-[#262626] bg-[#0A0A0A] p-8 text-center">
        <p className="font-mono text-xs text-[#A3A3A3] tracking-wider">
          RESOLVING TRANSFER // {shortHash(transferId, 6, 4)}
        </p>
      </div>
    );
  }

  if (phase === 'unavailable') {
    return (
      <div className="border border-[#262626] bg-[#0A0A0A] p-8 space-y-3">
        <div className="flex items-center gap-2.5 text-white">
          <Trash2 className="h-4 w-4 text-[#A3A3A3]" />
          <h1 className="text-base font-medium">Transfer unavailable</h1>
        </div>
        <p className="text-sm text-[#A3A3A3]">
          This link has already been claimed, permanently erased, or has expired.
        </p>
      </div>
    );
  }

  if (phase === 'error' && !transfer) {
    return (
      <div className="border border-[#262626] bg-[#0A0A0A] p-8 space-y-3">
        <div className="flex items-center gap-2.5 text-white">
          <AlertTriangle className="h-4 w-4 text-white" />
          <h1 className="text-base font-medium">Cannot decrypt transfer</h1>
        </div>
        <p className="font-mono text-xs text-[#A3A3A3]">{errorMessage}</p>
      </div>
    );
  }

  if (!transfer) return null;

  const isDisconnectedState =
    phase === 'error' || (mode !== 'cloud_ready' && p2pFailureReason !== null);
  const canDownload =
    phase === 'ready' && (mode === 'cloud_ready' || (mode === 'p2p' && senderOnline));
  const canSwitchToCloud =
    phase === 'ready' &&
    mode !== 'cloud_ready' &&
    senderOnline &&
    transfer.file_size <= MAX_CLOUD_BYTES &&
    p2pFailureReason !== null;

  return (
    <div className="space-y-4">
      <div className="border border-[#262626] bg-[#0A0A0A] divide-y divide-[#262626]">
        <div className="p-5 flex items-start justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center border border-[#262626] bg-black">
              <FileIcon className="h-4 w-4 text-white" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-medium text-white truncate">{transfer.file_name}</p>
              <p className="mt-1 font-mono text-xs text-[#A3A3A3]">
                {formatBytes(transfer.file_size)}
              </p>
            </div>
          </div>

          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 border border-[#262626] bg-black font-mono text-[11px] tracking-wider text-white shrink-0">
            {mode === 'cloud_ready' ? (
              <>
                <Cloud className="h-3 w-3" />
                CLOUD FALLBACK
              </>
            ) : isDisconnectedState ? (
              <>
                <WifiOff className="h-3 w-3" />
                DISCONNECTED
              </>
            ) : connectionType === 'turn_relay' ? (
              <>
                <Radio className="h-3 w-3" />
                TURN RELAY
              </>
            ) : connectionType === 'direct_p2p' ? (
              <>
                <Radio className="h-3 w-3" />
                DIRECT P2P
              </>
            ) : (
              <>
                <Radio className="h-3 w-3" />
                LIVE P2P
              </>
            )}
          </span>
        </div>

        {showFallbackWarning && phase !== 'completed_p2p' && phase !== 'completed_cloud' && (
          <div className="p-4 bg-[#111111] flex items-start gap-3">
            <AlertTriangle className="h-4 w-4 text-white shrink-0 mt-0.5" />
            <p className="text-xs text-[#A3A3A3]">
              Your browser does not support the File System Access API. Files over 500 MB use an
              IndexedDB/Blob fallback and may require extra disk or memory headroom.
            </p>
          </div>
        )}

        <div className="p-5 space-y-4">
          {notice && (
            <p className="font-mono text-xs text-white border border-[#262626] bg-black p-3">
              {notice}
            </p>
          )}

          {errorMessage && (
            <p className="font-mono text-xs text-white border border-[#262626] bg-[#171717] p-3">
              ERROR // {errorMessage}
            </p>
          )}

          {phase === 'ready' && mode !== 'cloud_ready' && !senderOnline && (
            <div className="border border-[#262626] bg-black p-4 space-y-1">
              <p className="font-mono text-xs text-white">
                {p2pFailureReason === 'sender_offline'
                  ? 'SENDER DISCONNECTED'
                  : 'WAITING FOR SENDER TO COME ONLINE'}
              </p>
              <p className="text-xs text-[#A3A3A3]">
                {p2pFailureReason === 'sender_offline'
                  ? 'Sender closed or left the tab. Ask them to keep the tab open or re-upload via Cloud Fallback.'
                  : 'Keep this tab open. Download unlocks automatically when the sender reconnects or saves to Cloud Fallback.'}
              </p>
            </div>
          )}

          {phase === 'ready' && (
            <div className="space-y-2.5">
              <button
                type="button"
                disabled={!canDownload}
                onClick={() => void handleDownload()}
                className={`w-full py-3 font-mono text-xs font-medium tracking-wider inline-flex items-center justify-center gap-2 transition-colors ${
                  canDownload
                    ? 'bg-white text-black hover:bg-[#E5E5E5]'
                    : 'bg-[#171717] text-[#737373] border border-[#262626] cursor-not-allowed'
                }`}
              >
                {p2pFailureReason && mode !== 'cloud_ready' ? (
                  <RefreshCw className="h-4 w-4" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
                {mode === 'cloud_ready'
                  ? 'DOWNLOAD & DECRYPT FROM CLOUD'
                  : !senderOnline
                    ? 'WAITING FOR SENDER...'
                    : p2pFailureReason
                      ? 'RETRY P2P CONNECTION'
                      : 'START DIRECT P2P DOWNLOAD'}
              </button>

              {canSwitchToCloud && !fallbackRequested && (
                <button
                  type="button"
                  onClick={() => void handleRequestCloudFallback()}
                  className="w-full py-2.5 font-mono text-xs border border-[#262626] bg-[#171717] text-white hover:bg-white hover:text-black transition-colors inline-flex items-center justify-center gap-2"
                >
                  <Cloud className="h-3.5 w-3.5" />
                  SWITCH TO CLOUD FALLBACK
                </button>
              )}
            </div>
          )}

          {phase === 'downloading' && progress && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs uppercase tracking-wider text-white">
                  {mode === 'cloud_ready'
                    ? 'STREAMING & DECRYPTING FROM CLOUD'
                    : progress.bytesTransferred === 0
                      ? 'NEGOTIATING WEBRTC P2P...'
                      : 'STREAMING & DECRYPTING P2P'}
                </span>
                <span className="font-mono text-xs text-white">{pct.toFixed(1)}%</span>
              </div>
              <div className="h-1.5 w-full bg-[#171717] overflow-hidden">
                <div
                  className="h-full bg-white transition-all duration-150"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="flex items-center justify-between font-mono text-xs text-[#A3A3A3]">
                <span>
                  {formatBytes(progress.bytesTransferred)} / {formatBytes(progress.totalBytes)}
                </span>
                <div className="flex items-center gap-4">
                  <span>{formatSpeed(progress.speedBytesPerSec)}</span>
                  <span>
                    ETA{' '}
                    {formatEta(
                      progress.totalBytes - progress.bytesTransferred,
                      progress.speedBytesPerSec
                    )}
                  </span>
                </div>
              </div>
            </div>
          )}

          {phase === 'completed_p2p' && (
            <div className="flex items-start gap-3 border border-[#262626] bg-black p-4">
              <CheckCircle2 className="h-4 w-4 text-white shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-xs font-medium text-white">
                  Download complete — verified and written directly to disk.
                </p>
                <p className="font-mono text-[11px] text-[#A3A3A3]">
                  Transferred peer-to-peer with AES-256-GCM encryption.
                </p>
              </div>
            </div>
          )}

          {phase === 'completed_cloud' && (
            <div className="flex items-start gap-3 border border-[#262626] bg-black p-4">
              <CheckCircle2 className="h-4 w-4 text-white shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-xs font-medium text-white">
                  Download complete — file permanently erased from cloud
                </p>
                <p className="font-mono text-[11px] text-[#A3A3A3]">
                  All bytes flushed to disk before burn-after-download confirmation.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
