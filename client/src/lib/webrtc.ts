import type { RealtimeChannel } from '@supabase/supabase-js';
import {
  base64UrlDecode,
  base64UrlEncode,
  decryptChunk,
  encryptChunk,
  generateBaseIv,
} from './crypto';
import type { DiskFileWriter } from './fileWriter';
import { IncrementalSha256 } from './sha256';
import { getSupabaseClient, type TransferMode } from './supabase';

export const P2P_CHUNK_SIZE = 32 * 1024; // 32 KB for cross-browser mobile SCTP stability
export const BUFFER_LOW_THRESHOLD = 256 * 1024; // 256 KB
export const BUFFER_HIGH_WATERMARK = 1024 * 1024; // 1 MB
const CONNECT_TIMEOUT_MS = 12_000;
const DISCONNECT_GRACE_MS = 6_000;

export type P2PConnectionType = 'direct_p2p' | 'turn_relay';

export type P2PFailureReason =
  | 'timeout'
  | 'nat_blocked'
  | 'sender_offline'
  | 'disconnected';

export class P2PDisconnectedError extends Error {
  readonly reason: P2PFailureReason;
  constructor(message: string, reason: P2PFailureReason = 'disconnected') {
    super(message);
    this.name = 'P2PDisconnectedError';
    this.reason = reason;
  }
}

export class ModeSwitchedError extends Error {
  readonly mode: TransferMode;
  constructor(mode: TransferMode) {
    super(`Transfer switched to ${mode}`);
    this.name = 'ModeSwitchedError';
    this.mode = mode;
  }
}

export interface TransferProgress {
  bytesTransferred: number;
  totalBytes: number;
  speedBytesPerSec: number;
}

export type SenderConnectionStatus =
  | 'waiting'
  | 'peer_detected'
  | 'connecting'
  | 'transferring'
  | 'completed'
  | 'error';

interface MetaPacket {
  type: 'meta';
  name: string;
  size: number;
  chunkSize: number;
  baseIv: string;
}

interface EofPacket {
  type: 'eof';
  totalChunks: number;
}

interface AckEofPacket {
  type: 'ack-eof';
}

type ControlPacket = MetaPacket | EofPacket | AckEofPacket;

export function getIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  const turnUrl = (import.meta.env.VITE_TURN_URL as string | undefined)?.trim();
  const turnUsername = (import.meta.env.VITE_TURN_USERNAME as string | undefined)?.trim();
  const turnCredential = (import.meta.env.VITE_TURN_CREDENTIAL as string | undefined)?.trim();

  if (turnUrl) {
    const urls = turnUrl
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    const turnServer: RTCIceServer = { urls: urls.length === 1 ? urls[0] : urls };
    if (turnUsername) turnServer.username = turnUsername;
    if (turnCredential) turnServer.credential = turnCredential;
    servers.push(turnServer);
  }

  return servers;
}

function createPeerConnection(): RTCPeerConnection {
  const pc = new RTCPeerConnection({
    iceServers: getIceServers(),
    iceTransportPolicy: 'all',
  });
  pc.onicecandidateerror = (event) => {
    const errEvent = event as RTCPeerConnectionIceErrorEvent;
    // Code 701 is normal STUN/TURN timeout on unused interfaces; log others cleanly
    if (errEvent.errorCode && errEvent.errorCode !== 701) {
      console.warn(
        `[WebRTC ICE] ${errEvent.url || 'candidate'} (${errEvent.errorCode}): ${errEvent.errorText}`
      );
    }
  };
  return pc;
}

async function detectConnectionType(pc: RTCPeerConnection): Promise<P2PConnectionType> {
  try {
    const stats = await pc.getStats();
    let activePair: { localCandidateId?: string; remoteCandidateId?: string } | null = null;
    const candidates = new Map<string, string>();

    stats.forEach((report) => {
      if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
        const candidateType = (report as { candidateType?: string }).candidateType;
        if (candidateType) {
          candidates.set(report.id, candidateType);
        }
      } else if (report.type === 'candidate-pair') {
        const pair = report as {
          state?: string;
          nominated?: boolean;
          localCandidateId?: string;
          remoteCandidateId?: string;
        };
        if (pair.state === 'succeeded' && (pair.nominated || !activePair)) {
          activePair = pair;
        }
      }
    });

    if (activePair) {
      const pair = activePair as { localCandidateId?: string; remoteCandidateId?: string };
      const localType = pair.localCandidateId ? candidates.get(pair.localCandidateId) : undefined;
      const remoteType = pair.remoteCandidateId ? candidates.get(pair.remoteCandidateId) : undefined;
      if (localType === 'relay' || remoteType === 'relay') {
        return 'turn_relay';
      }
    }
  } catch {
    // fallback to direct_p2p if getStats is unavailable
  }
  return 'direct_p2p';
}

function waitForBufferedAmountLow(
  dc: RTCDataChannel,
  signal: AbortSignal
): Promise<void> {
  if (dc.bufferedAmount <= BUFFER_LOW_THRESHOLD) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      dc.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    };

    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new P2PDisconnectedError('DataChannel closed during backpressure wait.'));
    };
    const onError = () => {
      cleanup();
      reject(new P2PDisconnectedError('DataChannel error during backpressure wait.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Transfer aborted', 'AbortError'));
    };

    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
    dc.addEventListener('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function frameBinaryChunk(
  chunkIndex: number,
  ciphertext: Uint8Array
): Uint8Array<ArrayBuffer> {
  const packet = new Uint8Array(4 + ciphertext.byteLength);
  const view = new DataView(packet.buffer);
  view.setUint32(0, chunkIndex >>> 0, false);
  packet.set(ciphertext, 4);
  return packet;
}

export interface P2PSenderSession {
  broadcastModeSwitched(mode: TransferMode): Promise<void>;
  destroy(): Promise<void>;
}

export function createP2PSenderSession(params: {
  transferId: string;
  file: File;
  encryptionKey: CryptoKey;
  onStatusChange: (status: SenderConnectionStatus, detail?: string) => void;
  onConnectionTypeChange?: (type: P2PConnectionType) => void;
  onProgress: (progress: TransferProgress) => void;
  onComplete: () => void;
  onCloudFallbackRequested?: () => void;
}): P2PSenderSession {
  const {
    transferId,
    file,
    encryptionKey,
    onStatusChange,
    onConnectionTypeChange,
    onProgress,
    onComplete,
    onCloudFallbackRequested,
  } = params;
  const supabase = getSupabaseClient();
  const channel: RealtimeChannel = supabase.channel(`transfer:${transferId}`, {
    config: { broadcast: { self: false } },
  });

  let pc: RTCPeerConnection | null = null;
  let activeAbort: AbortController | null = null;
  let activePeerId: string | null = null;
  let pendingCandidates: RTCIceCandidateInit[] = [];
  let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  const clearDisconnectTimer = () => {
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  };

  const cleanupPeer = () => {
    clearDisconnectTimer();
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    if (pc) {
      pc.onicecandidate = null;
      pc.onicecandidateerror = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.close();
      pc = null;
    }
    pendingCandidates = [];
  };

  const streamFileToDataChannel = async (
    dc: RTCDataChannel,
    signal: AbortSignal
  ): Promise<void> => {
    const baseIv = generateBaseIv();
    const meta: MetaPacket = {
      type: 'meta',
      name: file.name,
      size: file.size,
      chunkSize: P2P_CHUNK_SIZE,
      baseIv: base64UrlEncode(baseIv),
    };
    dc.send(JSON.stringify(meta));

    onStatusChange('transferring');
    const startedAt = performance.now();
    let offset = 0;
    let chunkIndex = 0;

    while (offset < file.size) {
      if (signal.aborted) {
        throw new DOMException('Transfer aborted', 'AbortError');
      }

      if (dc.bufferedAmount > BUFFER_HIGH_WATERMARK) {
        await waitForBufferedAmountLow(dc, signal);
      }

      const end = Math.min(offset + P2P_CHUNK_SIZE, file.size);
      const slice = file.slice(offset, end);
      const buffer = await slice.arrayBuffer();
      const encrypted = await encryptChunk(encryptionKey, baseIv, chunkIndex, buffer);
      const packet = frameBinaryChunk(chunkIndex, encrypted);

      if (dc.readyState !== 'open') {
        throw new P2PDisconnectedError('DataChannel closed while sending.');
      }

      dc.send(packet);
      offset = end;
      chunkIndex += 1;

      const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.05);
      onProgress({
        bytesTransferred: offset,
        totalBytes: file.size,
        speedBytesPerSec: offset / elapsedSec,
      });
    }

    const eof: EofPacket = { type: 'eof', totalChunks: chunkIndex };
    dc.send(JSON.stringify(eof));
  };

  const sendOffer = async (peerConn: RTCPeerConnection, peerId: string, iceRestart = false) => {
    const offer = await peerConn.createOffer(iceRestart ? { iceRestart: true } : undefined);
    await peerConn.setLocalDescription(offer);
    const localSdp = peerConn.localDescription;
    await channel.send({
      type: 'broadcast',
      event: 'sdp-offer',
      payload: {
        peerId,
        sdp: localSdp ? { type: localSdp.type, sdp: localSdp.sdp } : offer,
      },
    });
  };

  const handlePeerReady = async (peerId: string) => {
    if (destroyed) return;
    cleanupPeer();
    activePeerId = peerId;
    onStatusChange('connecting');

    const abortController = new AbortController();
    activeAbort = abortController;

    const peerConn = createPeerConnection();
    pc = peerConn;

    const dc = peerConn.createDataChannel('file-transfer', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;

    let completed = false;
    let opened = false;

    const connectTimer = setTimeout(() => {
      if (!opened && !completed && !destroyed) {
        onStatusChange(
          'error',
          'WebRTC connection timed out (NAT/firewall blocked direct P2P).'
        );
        cleanupPeer();
        onCloudFallbackRequested?.();
      }
    }, CONNECT_TIMEOUT_MS);

    dc.onopen = () => {
      opened = true;
      clearTimeout(connectTimer);
      clearDisconnectTimer();
      void detectConnectionType(peerConn).then((type) => {
        if (!destroyed) onConnectionTypeChange?.(type);
      });
      streamFileToDataChannel(dc, abortController.signal).catch((err) => {
        if (destroyed || (err instanceof DOMException && err.name === 'AbortError')) return;
        onStatusChange('error', err instanceof Error ? err.message : 'P2P send failed.');
      });
    };

    dc.onmessage = (event) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data) as ControlPacket;
          if (msg.type === 'ack-eof' && !completed) {
            completed = true;
            clearDisconnectTimer();
            onStatusChange('completed');
            onComplete();
          }
        } catch {
          // ignore malformed control message
        }
      }
    };

    dc.onclose = () => {
      clearTimeout(connectTimer);
      if (!completed && !destroyed && !abortController.signal.aborted) {
        onStatusChange('waiting', 'Receiver disconnected. Waiting for peer...');
      }
    };

    peerConn.onicecandidate = (event) => {
      if (event.candidate && !destroyed) {
        void channel.send({
          type: 'broadcast',
          event: 'ice-candidate',
          payload: { peerId, from: 'sender', candidate: event.candidate.toJSON() },
        });
      }
    };

    peerConn.oniceconnectionstatechange = () => {
      if (completed || destroyed) return;
      const state = peerConn.iceConnectionState;

      if (state === 'connected' || state === 'completed') {
        clearDisconnectTimer();
        return;
      }

      if (state === 'disconnected') {
        if (!disconnectTimer) {
          peerConn.restartIce?.();
          void sendOffer(peerConn, peerId, true).catch(() => {});
          disconnectTimer = setTimeout(() => {
            if (!completed && !destroyed && peerConn.iceConnectionState === 'disconnected') {
              clearTimeout(connectTimer);
              onStatusChange('error', 'Connection lost after transient disconnect.');
              onCloudFallbackRequested?.();
            }
          }, DISCONNECT_GRACE_MS);
        }
        return;
      }

      if (state === 'failed') {
        clearTimeout(connectTimer);
        clearDisconnectTimer();
        onStatusChange('error', 'ICE failed (NAT/firewall blocked direct P2P).');
        onCloudFallbackRequested?.();
      }
    };

    await sendOffer(peerConn, peerId, false);
  };

  channel
    .on('broadcast', { event: 'peer-ready' }, ({ payload }) => {
      const peerId = (payload as { peerId?: string })?.peerId;
      if (peerId) {
        onStatusChange('peer_detected');
        void handlePeerReady(peerId);
      }
    })
    .on('broadcast', { event: 'request-cloud-fallback' }, () => {
      if (!destroyed) {
        onCloudFallbackRequested?.();
      }
    })
    .on('broadcast', { event: 'sdp-answer' }, async ({ payload }) => {
      const data = payload as { peerId?: string; sdp?: RTCSessionDescriptionInit };
      if (!pc || !data?.sdp || data.peerId !== activePeerId) return;
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      for (const candidate of pendingCandidates) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      }
      pendingCandidates = [];
    })
    .on('broadcast', { event: 'ice-candidate' }, async ({ payload }) => {
      const data = payload as {
        peerId?: string;
        from?: string;
        candidate?: RTCIceCandidateInit;
      };
      if (!pc || data.from !== 'receiver' || data.peerId !== activePeerId || !data.candidate) {
        return;
      }
      if (pc.remoteDescription) {
        await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
      } else {
        pendingCandidates.push(data.candidate);
      }
    })
    .subscribe(async (status) => {
      if (status === 'SUBSCRIBED' && !destroyed) {
        await channel.track({
          role: 'sender',
          online_at: new Date().toISOString(),
        });
        onStatusChange('waiting');
      }
    });

  return {
    async broadcastModeSwitched(mode: TransferMode) {
      await channel.send({
        type: 'broadcast',
        event: 'mode-switched',
        payload: { mode },
      });
    },
    async destroy() {
      destroyed = true;
      cleanupPeer();
      await supabase.removeChannel(channel);
    },
  };
}

export interface P2PReceiverChannel {
  isSenderOnline(): boolean;
  requestCloudFallback(): Promise<void>;
  startDownload(params: {
    encryptionKey: CryptoKey;
    writer: DiskFileWriter;
    onConnectionTypeChange?: (type: P2PConnectionType) => void;
    onProgress: (progress: TransferProgress) => void;
    signal?: AbortSignal;
  }): Promise<string>;
  destroy(): Promise<void>;
}

export function createP2PReceiverChannel(params: {
  transferId: string;
  onSenderPresenceChange: (online: boolean) => void;
  onModeSwitched: (mode: TransferMode) => void;
}): P2PReceiverChannel {
  const { transferId, onSenderPresenceChange, onModeSwitched } = params;
  const supabase = getSupabaseClient();
  const channel: RealtimeChannel = supabase.channel(`transfer:${transferId}`, {
    config: { broadcast: { self: false } },
  });

  const peerId =
    typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  let senderOnline = false;
  let switchedMode: TransferMode | null = null;
  let destroyed = false;

  let onOfferHandler: ((sdp: RTCSessionDescriptionInit) => void) | null = null;
  let onIceHandler: ((candidate: RTCIceCandidateInit) => void) | null = null;
  let onModeSwitchedInternal: ((mode: TransferMode) => void) | null = null;
  let onSenderLeftInternal: (() => void) | null = null;

  const checkPresence = () => {
    const state = channel.presenceState<{ role?: string }>();
    const online = Object.values(state)
      .flat()
      .some((entry) => entry.role === 'sender');
    if (online !== senderOnline) {
      senderOnline = online;
      onSenderPresenceChange(online);
      if (!online) {
        onSenderLeftInternal?.();
      }
    }
  };

  channel
    .on('presence', { event: 'sync' }, checkPresence)
    .on('presence', { event: 'join' }, checkPresence)
    .on('presence', { event: 'leave' }, checkPresence)
    .on('broadcast', { event: 'mode-switched' }, ({ payload }) => {
      const mode = (payload as { mode?: TransferMode })?.mode;
      if (mode) {
        switchedMode = mode;
        onModeSwitched(mode);
        onModeSwitchedInternal?.(mode);
      }
    })
    .on('broadcast', { event: 'sdp-offer' }, ({ payload }) => {
      const data = payload as { peerId?: string; sdp?: RTCSessionDescriptionInit };
      if (data?.peerId === peerId && data.sdp) {
        onOfferHandler?.(data.sdp);
      }
    })
    .on('broadcast', { event: 'ice-candidate' }, ({ payload }) => {
      const data = payload as {
        peerId?: string;
        from?: string;
        candidate?: RTCIceCandidateInit;
      };
      if (data?.peerId === peerId && data.from === 'sender' && data.candidate) {
        onIceHandler?.(data.candidate);
      }
    })
    .subscribe();

  return {
    isSenderOnline() {
      return senderOnline;
    },

    async requestCloudFallback() {
      await channel.send({
        type: 'broadcast',
        event: 'request-cloud-fallback',
        payload: { peerId },
      });
    },

    startDownload({ encryptionKey, writer, onConnectionTypeChange, onProgress, signal }) {
      return new Promise<string>((resolve, reject) => {
        if (switchedMode === 'cloud_ready') {
          reject(new ModeSwitchedError('cloud_ready'));
          return;
        }

        const pc = createPeerConnection();
        const pendingCandidates: RTCIceCandidateInit[] = [];
        let settled = false;
        let dataChannelOpened = false;
        let disconnectTimer: ReturnType<typeof setTimeout> | null = null;

        const clearDisconnectTimer = () => {
          if (disconnectTimer) {
            clearTimeout(disconnectTimer);
            disconnectTimer = null;
          }
        };

        const connectTimeout = setTimeout(() => {
          if (!dataChannelOpened && !settled) {
            void writer.abort();
            finish(
              new P2PDisconnectedError(
                'Connection timed out (NAT/firewall blocked direct P2P).',
                'timeout'
              )
            );
          }
        }, CONNECT_TIMEOUT_MS);

        const finish = (err?: unknown, sha256Hex?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(connectTimeout);
          clearDisconnectTimer();
          onOfferHandler = null;
          onIceHandler = null;
          onModeSwitchedInternal = null;
          onSenderLeftInternal = null;
          pc.close();
          if (err) reject(err);
          else resolve(sha256Hex ?? '');
        };

        if (signal) {
          signal.addEventListener(
            'abort',
            () => {
              void writer.abort();
              finish(new DOMException('Download aborted', 'AbortError'));
            },
            { once: true }
          );
        }

        onModeSwitchedInternal = (mode) => {
          if (mode === 'cloud_ready') {
            void writer.abort();
            finish(new ModeSwitchedError('cloud_ready'));
          }
        };

        onSenderLeftInternal = () => {
          if (!settled) {
            void writer.abort();
            finish(
              new P2PDisconnectedError(
                'Sender disconnected — ask them to keep the tab open or re-upload via Cloud Fallback.',
                'sender_offline'
              )
            );
          }
        };

        pc.onicecandidate = (event) => {
          if (event.candidate && !destroyed) {
            void channel.send({
              type: 'broadcast',
              event: 'ice-candidate',
              payload: {
                peerId,
                from: 'receiver',
                candidate: event.candidate.toJSON(),
              },
            });
          }
        };

        pc.oniceconnectionstatechange = () => {
          if (settled) return;
          const state = pc.iceConnectionState;

          if (state === 'connected' || state === 'completed') {
            clearDisconnectTimer();
            return;
          }

          if (state === 'disconnected') {
            if (!disconnectTimer) {
              disconnectTimer = setTimeout(() => {
                if (!settled && pc.iceConnectionState === 'disconnected') {
                  void writer.abort();
                  finish(
                    new P2PDisconnectedError(
                      'Peer connection dropped and ICE recovery timed out.',
                      'disconnected'
                    )
                  );
                }
              }, DISCONNECT_GRACE_MS);
            }
            return;
          }

          if (state === 'failed') {
            void writer.abort();
            finish(
              new P2PDisconnectedError(
                'NAT/firewall blocked direct P2P connection.',
                'nat_blocked'
              )
            );
          }
        };

        onIceHandler = async (candidate) => {
          if (pc.remoteDescription) {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
          } else {
            pendingCandidates.push(candidate);
          }
        };

        onOfferHandler = async (sdp) => {
          await pc.setRemoteDescription(new RTCSessionDescription(sdp));
          for (const candidate of pendingCandidates) {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
          }
          pendingCandidates.length = 0;

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          const localSdp = pc.localDescription;
          await channel.send({
            type: 'broadcast',
            event: 'sdp-answer',
            payload: {
              peerId,
              sdp: localSdp ? { type: localSdp.type, sdp: localSdp.sdp } : answer,
            },
          });
        };

        pc.ondatachannel = (event) => {
          dataChannelOpened = true;
          clearTimeout(connectTimeout);
          clearDisconnectTimer();
          void detectConnectionType(pc).then((type) => {
            if (!settled) onConnectionTypeChange?.(type);
          });
          const dc = event.channel;
          dc.binaryType = 'arraybuffer';

          let baseIv: Uint8Array<ArrayBuffer> | null = null;
          let totalSize = 0;
          let bytesReceived = 0;
          const receivedChunks = new Set<number>();
          const hasher = new IncrementalSha256();
          const startedAt = performance.now();
          let writeChain = Promise.resolve();

          dc.onmessage = (msgEvent) => {
            if (typeof msgEvent.data === 'string') {
              const packet = JSON.parse(msgEvent.data) as ControlPacket;
              if (packet.type === 'meta') {
                baseIv = base64UrlDecode(packet.baseIv);
                totalSize = packet.size;
              } else if (packet.type === 'eof') {
                writeChain = writeChain
                  .then(async () => {
                    await writer.close();
                    if (dc.readyState === 'open') {
                      dc.send(JSON.stringify({ type: 'ack-eof' } satisfies AckEofPacket));
                    }
                    finish(undefined, hasher.hex());
                  })
                  .catch(async (err) => {
                    await writer.abort();
                    finish(err);
                  });
              }
              return;
            }

            if (msgEvent.data instanceof ArrayBuffer) {
              const raw = new Uint8Array(msgEvent.data);
              writeChain = writeChain
                .then(async () => {
                  if (!baseIv) {
                    throw new Error('Received encrypted chunk before metadata header.');
                  }
                  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
                  const chunkIndex = view.getUint32(0, false);

                  if (receivedChunks.has(chunkIndex)) {
                    return;
                  }
                  receivedChunks.add(chunkIndex);

                  const ciphertext = new Uint8Array(raw.subarray(4));
                  const plaintext = await decryptChunk(
                    encryptionKey,
                    baseIv,
                    chunkIndex,
                    ciphertext
                  );
                  hasher.update(plaintext);
                  await writer.write(plaintext);
                  bytesReceived += plaintext.byteLength;
                  const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.05);
                  onProgress({
                    bytesTransferred: bytesReceived,
                    totalBytes: totalSize,
                    speedBytesPerSec: bytesReceived / elapsedSec,
                  });
                })
                .catch(async (err) => {
                  await writer.abort();
                  finish(err);
                });
            }
          };

          dc.onclose = () => {
            if (!settled) {
              void writer.abort();
              finish(
                new P2PDisconnectedError(
                  senderOnline
                    ? 'DataChannel closed unexpectedly before transfer finished.'
                    : 'Sender disconnected — ask them to keep the tab open or re-upload via Cloud Fallback.',
                  senderOnline ? 'disconnected' : 'sender_offline'
                )
              );
            }
          };
        };

        void channel.send({
          type: 'broadcast',
          event: 'peer-ready',
          payload: { peerId },
        });
      });
    },

    async destroy() {
      destroyed = true;
      onOfferHandler = null;
      onIceHandler = null;
      onModeSwitchedInternal = null;
      onSenderLeftInternal = null;
      await supabase.removeChannel(channel);
    },
  };
}
