import type { RealtimeChannel } from '@supabase/supabase-js';
import {
  CHUNK_SIZE,
  base64UrlDecode,
  base64UrlEncode,
  decryptChunk,
  encryptChunk,
  generateBaseIv,
} from './crypto';
import type { DiskFileWriter } from './fileWriter';
import { getSupabaseClient, type TransferMode } from './supabase';

export const BUFFER_LOW_THRESHOLD = 256 * 1024; // 256 KB
export const BUFFER_HIGH_WATERMARK = 1024 * 1024; // 1 MB

export class P2PDisconnectedError extends Error {
  constructor(message = 'Peer disconnected before transfer completed.') {
    super(message);
    this.name = 'P2PDisconnectedError';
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
  onProgress: (progress: TransferProgress) => void;
  onComplete: () => void;
}): P2PSenderSession {
  const { transferId, file, encryptionKey, onStatusChange, onProgress, onComplete } = params;
  const supabase = getSupabaseClient();
  const channel: RealtimeChannel = supabase.channel(`transfer:${transferId}`, {
    config: { broadcast: { self: false } },
  });

  let pc: RTCPeerConnection | null = null;
  let activeAbort: AbortController | null = null;
  let activePeerId: string | null = null;
  let pendingCandidates: RTCIceCandidateInit[] = [];
  let destroyed = false;

  const cleanupPeer = () => {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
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
      chunkSize: CHUNK_SIZE,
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

      const end = Math.min(offset + CHUNK_SIZE, file.size);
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

  const handlePeerReady = async (peerId: string) => {
    if (destroyed) return;
    cleanupPeer();
    activePeerId = peerId;
    onStatusChange('connecting');

    const abortController = new AbortController();
    activeAbort = abortController;

    const peerConn = new RTCPeerConnection({ iceServers: getIceServers() });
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
          'WebRTC connection timed out (NAT/firewall may block direct P2P). Use Save to Cloud or configure TURN.'
        );
        cleanupPeer();
      }
    }, 15_000);

    dc.onopen = () => {
      opened = true;
      clearTimeout(connectTimer);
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
            onStatusChange('completed');
            onComplete();
          }
        } catch {
          // ignore malformed control message
        }
      }
    };

    dc.onclose = () => {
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

    peerConn.onconnectionstatechange = () => {
      if (
        !completed &&
        !destroyed &&
        (peerConn.connectionState === 'failed' || peerConn.connectionState === 'disconnected')
      ) {
        onStatusChange('waiting', 'Connection interrupted. Waiting for peer...');
      }
    };

    peerConn.oniceconnectionstatechange = () => {
      if (!completed && !destroyed && peerConn.iceConnectionState === 'failed') {
        clearTimeout(connectTimer);
        onStatusChange(
          'error',
          'ICE failed (NAT/firewall blocked direct P2P). Use Save to Cloud or configure TURN.'
        );
      }
    };

    const offer = await peerConn.createOffer();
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

  channel
    .on('broadcast', { event: 'peer-ready' }, ({ payload }) => {
      const peerId = (payload as { peerId?: string })?.peerId;
      if (peerId) {
        onStatusChange('peer_detected');
        void handlePeerReady(peerId);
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
  startDownload(params: {
    encryptionKey: CryptoKey;
    writer: DiskFileWriter;
    onProgress: (progress: TransferProgress) => void;
    signal?: AbortSignal;
  }): Promise<void>;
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

  const checkPresence = () => {
    const state = channel.presenceState<{ role?: string }>();
    const online = Object.values(state)
      .flat()
      .some((entry) => entry.role === 'sender');
    if (online !== senderOnline) {
      senderOnline = online;
      onSenderPresenceChange(online);
    }
  };

  let onOfferHandler: ((sdp: RTCSessionDescriptionInit) => void) | null = null;
  let onIceHandler: ((candidate: RTCIceCandidateInit) => void) | null = null;
  let onModeSwitchedInternal: ((mode: TransferMode) => void) | null = null;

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

    startDownload({ encryptionKey, writer, onProgress, signal }) {
      return new Promise<void>((resolve, reject) => {
        if (switchedMode === 'cloud_ready') {
          reject(new ModeSwitchedError('cloud_ready'));
          return;
        }

        const pc = new RTCPeerConnection({ iceServers: getIceServers() });
        const pendingCandidates: RTCIceCandidateInit[] = [];
        let settled = false;
        let dataChannelOpened = false;

        const connectTimeout = setTimeout(() => {
          if (!dataChannelOpened && !settled) {
            void writer.abort();
            finish(
              new P2PDisconnectedError(
                'WebRTC connection timed out (NAT/firewall blocked direct P2P). Ask sender to click "Save to Cloud" or configure TURN.'
              )
            );
          }
        }, 15_000);

        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(connectTimeout);
          onOfferHandler = null;
          onIceHandler = null;
          onModeSwitchedInternal = null;
          pc.close();
          if (err) reject(err);
          else resolve();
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

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
            void writer.abort();
            finish(new P2PDisconnectedError('WebRTC peer connection lost.'));
          }
        };

        pc.oniceconnectionstatechange = () => {
          if (pc.iceConnectionState === 'failed') {
            void writer.abort();
            finish(
              new P2PDisconnectedError(
                'ICE failed (NAT/firewall blocked direct P2P). Ask sender to click "Save to Cloud".'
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
          const dc = event.channel;
          dc.binaryType = 'arraybuffer';

          let baseIv: Uint8Array<ArrayBuffer> | null = null;
          let totalSize = 0;
          let bytesReceived = 0;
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
                    finish();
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
                  const ciphertext = new Uint8Array(raw.subarray(4));
                  const plaintext = await decryptChunk(
                    encryptionKey,
                    baseIv,
                    chunkIndex,
                    ciphertext
                  );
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
              finish(new P2PDisconnectedError('DataChannel closed unexpectedly.'));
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
      await supabase.removeChannel(channel);
    },
  };
}
