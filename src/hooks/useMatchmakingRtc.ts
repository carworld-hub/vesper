import { useCallback, useEffect, useRef, useState } from 'react';
import { buildWebSocketUrl, fetchIceServers } from '../services/rtcClient';
import { ChatMessage, ConnectionStatus } from '../types';

interface UseMatchmakingRtcOptions {
  onToast: (message: string) => void;
}

type PendingRoomIntent =
  | { kind: 'find' }
  | { kind: 'rejoin'; roomId: string };

const HEARTBEAT_SEND_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 35_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const ICE_RESTART_TIMEOUT_MS = 10_000;
const VOICE_MAX_BITRATE_BPS = 64_000;

function optimizeRemoteOpusSdp(sdp: string | undefined): string | undefined {
  if (!sdp) return sdp;
  const lines = sdp.split('\r\n');
  let opusPayloadType: string | null = null;

  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
    if (match) {
      opusPayloadType = match[1];
      break;
    }
  }
  if (!opusPayloadType) return sdp;

  const fmtpPrefix = `a=fmtp:${opusPayloadType} `;
  let changed = false;

  const updated = lines.map((line) => {
    if (!line.startsWith(fmtpPrefix)) return line;
    const rawParams = line.slice(fmtpPrefix.length).trim();
    const map = new Map<string, string>();
    for (const part of rawParams.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      } else {
        map.set(trimmed, '');
      }
    }
    map.set('useinbandfec', '1');
    map.set('usedtx', '0');
    map.set('maxaveragebitrate', String(VOICE_MAX_BITRATE_BPS));
    map.set('maxplaybackrate', '48000');

    const rebuilt = Array.from(map.entries())
      .map(([k, v]) => (v ? `${k}=${v}` : k))
      .join(';');
    changed = true;
    return `${fmtpPrefix}${rebuilt}`;
  });

  return changed ? updated.join('\r\n') : sdp;
}

async function configureAudioSender(sender: RTCRtpSender | null): Promise<void> {
  if (!sender || typeof sender.getParameters !== 'function') return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    // Apply maxBitrate first across all browsers (Chrome, Edge, Firefox, Safari)
    params.encodings = params.encodings.map((enc) => ({
      ...enc,
      maxBitrate: VOICE_MAX_BITRATE_BPS,
    }));
    await sender.setParameters(params);
  } catch {
    // Some browsers disallow modifying encoding bitrate before negotiation
  }

  // Apply optional priority hints separately so unsupported engines (e.g. Firefox) keep maxBitrate
  try {
    const params = sender.getParameters();
    if (params.encodings && params.encodings.length > 0) {
      params.encodings = params.encodings.map((enc) => ({
        ...enc,
        priority: 'high' as RTCPriorityType,
        networkPriority: 'high' as RTCPriorityType,
      }));
      await sender.setParameters(params);
    }
  } catch {
    // Ignore unsupported priority parameters
  }
}

export function useMatchmakingRtc({ onToast }: UseMatchmakingRtcOptions) {
  const wsRef = useRef<WebSocket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const audioSenderRef = useRef<RTCRtpSender | null>(null);
  const videoSenderRef = useRef<RTCRtpSender | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const pendingIceRoomIdRef = useRef<string | null>(null);

  const sessionTokenRef = useRef<string | null>(null);
  const activeRoomIdRef = useRef<string | null>(null);
  const lastConversationRoomIdRef = useRef<string | null>(null);
  const roleRef = useRef<'caller' | 'callee' | null>(null);
  const pendingIntentRef = useRef<PendingRoomIntent | null>(null);
  const makingOfferRef = useRef(false);
  const iceRestartAttemptedRef = useRef(false);
  const iceRestartTimerRef = useRef<number | null>(null);
  const connectTimeoutRef = useRef<number | null>(null);
  const iceServersRef = useRef<RTCIceServer[]>([
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ]);
  const iceServersFetchedAtRef = useRef<number>(0);
  const iceConfigPromiseRef = useRef<Promise<RTCIceServer[]> | null>(null);

  const mountedRef = useRef(true);
  const lastActivityAtRef = useRef<number>(Date.now());
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const heartbeatTimerRef = useRef<number | null>(null);

  const [wsConnected, setWsConnected] = useState(false);
  const [onlineCount, setOnlineCount] = useState(0);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('idle');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [peerRole, setPeerRole] = useState<'caller' | 'callee' | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remoteHasVideo, setRemoteHasVideo] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);

  const peerLabel = useCallback(() => {
    if (roleRef.current === 'caller') return 'Peer A (caller)';
    if (roleRef.current === 'callee') return 'Peer B (callee)';
    return 'Peer (unassigned)';
  }, []);

  const describeTrack = useCallback((track: MediaStreamTrack | null | undefined) => {
    if (!track) return null;
    return {
      id: track.id,
      kind: track.kind,
      enabled: track.enabled,
      muted: track.muted,
      readyState: track.readyState,
    };
  }, []);

  const describeStreamTracks = useCallback(
    (stream: MediaStream | null | undefined) =>
      stream ? stream.getTracks().map((t) => describeTrack(t)) : [],
    [describeTrack]
  );

  const logRtc = useCallback(
    (event: string, details?: Record<string, unknown>) => {
      const pc = pcRef.current;
      console.info(`[Vesper RTC][${peerLabel()}] ${event}`, {
        roomId: activeRoomIdRef.current,
        signalingState: pc?.signalingState ?? 'none',
        iceConnectionState: pc?.iceConnectionState ?? 'none',
        iceGatheringState: pc?.iceGatheringState ?? 'none',
        connectionState: pc?.connectionState ?? 'none',
        ...(details ?? {}),
      });
    },
    [peerLabel]
  );

  const sendWs = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  const refreshRemoteVideoState = useCallback(() => {
    const stream = remoteStreamRef.current;
    if (!stream) {
      setRemoteHasVideo(false);
      return;
    }
    const liveVideo = stream
      .getVideoTracks()
      .some((t) => t.readyState === 'live' && !t.muted);
    setRemoteHasVideo(liveVideo);
  }, []);

  const clearIceRestartTimer = useCallback(() => {
    if (iceRestartTimerRef.current) {
      window.clearTimeout(iceRestartTimerRef.current);
      iceRestartTimerRef.current = null;
    }
  }, []);

  const clearConnectTimeout = useCallback(() => {
    if (connectTimeoutRef.current) {
      window.clearTimeout(connectTimeoutRef.current);
      connectTimeoutRef.current = null;
    }
  }, []);

  const closePeerConnection = useCallback(
    (preserveRoomIdForIce?: string) => {
      clearIceRestartTimer();
      clearConnectTimeout();
      iceRestartAttemptedRef.current = false;
      makingOfferRef.current = false;

      const pc = pcRef.current;
      if (pc) {
        pc.onicecandidate = null;
        pc.onicegatheringstatechange = null;
        pc.onsignalingstatechange = null;
        pc.ontrack = null;
        pc.onconnectionstatechange = null;
        pc.oniceconnectionstatechange = null;

        try {
          pc.getSenders().forEach((sender) => {
            void sender.replaceTrack(null).catch(() => {});
          });
        } catch {
          // ignore sender cleanup errors
        }

        try {
          pc.close();
        } catch {
          // ignore close errors
        }
        pcRef.current = null;
      }

      audioSenderRef.current = null;
      videoSenderRef.current = null;
      if (!preserveRoomIdForIce || pendingIceRoomIdRef.current !== preserveRoomIdForIce) {
        pendingIceRef.current = [];
        pendingIceRoomIdRef.current = preserveRoomIdForIce || null;
      }

      if (remoteStreamRef.current) {
        remoteStreamRef.current.getTracks().forEach((track) => {
          track.onended = null;
          track.onmute = null;
          track.onunmute = null;
          remoteStreamRef.current?.removeTrack(track);
        });
        remoteStreamRef.current = null;
      }

      setRemoteStream(null);
      setRemoteHasVideo(false);
    },
    [clearConnectTimeout, clearIceRestartTimer]
  );

  const syncLocalStream = useCallback(
    (stream: MediaStream | null) => {
      localStreamRef.current = stream;

      const audioTrack = stream?.getAudioTracks()[0] ?? null;
      const videoTrack = stream?.getVideoTracks()[0] ?? null;

      logRtc('syncLocalStream', {
        localTracks: describeStreamTracks(stream),
        hasAudioSender: Boolean(audioSenderRef.current),
        hasVideoSender: Boolean(videoSenderRef.current),
      });

      if (audioSenderRef.current) {
        if (stream && typeof audioSenderRef.current.setStreams === 'function') {
          try {
            audioSenderRef.current.setStreams(stream);
          } catch {
            // ignore setStreams failure on unsupported engines
          }
        }
        if (audioSenderRef.current.track !== audioTrack) {
          void audioSenderRef.current
            .replaceTrack(audioTrack)
            .then(() => configureAudioSender(audioSenderRef.current))
            .catch(() => {});
        } else {
          void configureAudioSender(audioSenderRef.current);
        }
      }
      if (videoSenderRef.current) {
        if (stream && typeof videoSenderRef.current.setStreams === 'function') {
          try {
            videoSenderRef.current.setStreams(stream);
          } catch {
            // ignore setStreams failure on unsupported engines
          }
        }
        if (videoSenderRef.current.track !== videoTrack) {
          void videoSenderRef.current.replaceTrack(videoTrack).catch(() => {});
        }
      }
    },
    [describeStreamTracks, logRtc]
  );

  const sendOffer = useCallback(
    async (roomId: string, pc: RTCPeerConnection, iceRestart = false, freshPc = false) => {
      if (makingOfferRef.current) return;
      if (activeRoomIdRef.current !== roomId || pcRef.current !== pc) return;
      if (pc.signalingState !== 'stable') return;

      makingOfferRef.current = true;
      try {
        const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
        if (activeRoomIdRef.current !== roomId || pcRef.current !== pc) return;
        await pc.setLocalDescription(offer);
        await configureAudioSender(audioSenderRef.current);
        if (activeRoomIdRef.current !== roomId || pcRef.current !== pc) return;
        logRtc('outgoing rtc:offer', {
          iceRestart,
          freshPc,
          transceivers: pc.getTransceivers().map((t) => ({
            mid: t.mid,
            direction: t.direction,
            currentDirection: t.currentDirection,
            senderTrack: describeTrack(t.sender.track),
            receiverTrack: describeTrack(t.receiver.track),
          })),
        });
        sendWs({
          type: 'rtc:offer',
          roomId,
          sdp: pc.localDescription,
          ...(freshPc ? { freshPc: true } : {}),
        });
      } catch {
        // ignore transient offer error
      } finally {
        makingOfferRef.current = false;
      }
    },
    [describeTrack, logRtc, sendWs]
  );

  const armHandshakeTimeout = useCallback(
    (roomId: string, durationMs = HANDSHAKE_TIMEOUT_MS) => {
      clearConnectTimeout();
      connectTimeoutRef.current = window.setTimeout(() => {
        connectTimeoutRef.current = null;
        if (!mountedRef.current || activeRoomIdRef.current !== roomId) return;

        const pc = pcRef.current;
        if (
          pc &&
          (pc.connectionState === 'connected' ||
            pc.iceConnectionState === 'connected' ||
            pc.iceConnectionState === 'completed')
        ) {
          return;
        }

        if (pc && roleRef.current === 'caller' && !iceRestartAttemptedRef.current) {
          iceRestartAttemptedRef.current = true;
          setConnectionStatus('reconnecting');
          pc.restartIce();
          void sendOffer(roomId, pc, true);
          armHandshakeTimeout(roomId, ICE_RESTART_TIMEOUT_MS);
          return;
        }

        setConnectionStatus('failed');
        setConnectionError(
          'Connection timed out while establishing peer media. You can retry or skip to another participant.'
        );
      }, durationMs);
    },
    [clearConnectTimeout, sendOffer]
  );

  const createPeerConnection = useCallback(
    (roomId: string, role: 'caller' | 'callee') => {
      closePeerConnection(roomId);
      activeRoomIdRef.current = roomId;
      setActiveRoomId(roomId);

      const pc = new RTCPeerConnection({
        iceServers: iceServersRef.current,
        iceCandidatePoolSize: 4,
      });
      pcRef.current = pc;

      const stream = localStreamRef.current;
      const audioTrack = stream?.getAudioTracks()[0] ?? null;
      const videoTrack = stream?.getVideoTracks()[0] ?? null;

      // Only the caller pre-creates sendrecv transceivers for the offer.
      // Per JSEP, pre-created addTransceiver() entries on the callee are NOT matched
      // to remote offer m-lines during setRemoteDescription(offer), which leaves the
      // callee's tracks on orphaned mid=null transceivers and forces recvonly answers.
      if (role === 'caller') {
        const audioTransceiver = audioTrack
          ? pc.addTransceiver(audioTrack, {
              direction: 'sendrecv',
              streams: stream ? [stream] : [],
            })
          : pc.addTransceiver('audio', {
              direction: 'sendrecv',
              streams: stream ? [stream] : [],
            });
        const videoTransceiver = videoTrack
          ? pc.addTransceiver(videoTrack, {
              direction: 'sendrecv',
              streams: stream ? [stream] : [],
            })
          : pc.addTransceiver('video', {
              direction: 'sendrecv',
              streams: stream ? [stream] : [],
            });

        audioSenderRef.current = audioTransceiver.sender;
        videoSenderRef.current = videoTransceiver.sender;

        if (audioTrack) {
          void configureAudioSender(audioTransceiver.sender);
        }
      }

      logRtc('createPeerConnection', {
        role,
        localTracks: describeStreamTracks(stream),
        preCreatedTransceivers: pc.getTransceivers().length,
      });

      const incomingStream = new MediaStream();
      remoteStreamRef.current = incomingStream;
      setRemoteStream(incomingStream);

      pc.ontrack = (event) => {
        const track = event.track;
        if (!remoteStreamRef.current) return;

        const alreadyPresent = remoteStreamRef.current
          .getTracks()
          .some((t) => t.id === track.id);
        if (!alreadyPresent) {
          remoteStreamRef.current.addTrack(track);
        }

        logRtc('ontrack', {
          track: describeTrack(track),
          transceiverMid: event.transceiver?.mid ?? null,
          transceiverDirection: event.transceiver?.direction ?? null,
          transceiverCurrentDirection: event.transceiver?.currentDirection ?? null,
          remoteTracksCount: remoteStreamRef.current.getTracks().length,
        });

        track.onunmute = () => {
          logRtc('remote track unmute', { track: describeTrack(track) });
          refreshRemoteVideoState();
        };
        track.onmute = () => {
          logRtc('remote track mute', { track: describeTrack(track) });
          refreshRemoteVideoState();
        };
        track.onended = () => {
          logRtc('remote track ended', { track: describeTrack(track) });
          refreshRemoteVideoState();
        };

        setRemoteStream(new MediaStream(remoteStreamRef.current.getTracks()));
        refreshRemoteVideoState();
      };

      pc.onicecandidate = (event) => {
        if (event.candidate && activeRoomIdRef.current === roomId) {
          const candidateJson = event.candidate.toJSON();
          logRtc('outgoing rtc:ice', {
            candidateType: event.candidate.type ?? 'unknown',
            protocol: event.candidate.protocol ?? 'unknown',
            sdpMid: candidateJson.sdpMid ?? null,
          });
          sendWs({
            type: 'rtc:ice',
            roomId,
            candidate: candidateJson,
          });
        } else if (!event.candidate) {
          logRtc('ice gathering complete');
        }
      };

      pc.onicegatheringstatechange = () => {
        logRtc('iceGatheringStateChange');
      };

      pc.onsignalingstatechange = () => {
        logRtc('signalingStateChange');
      };

      const evaluateConnectionState = () => {
        if (pcRef.current !== pc || activeRoomIdRef.current !== roomId) return;
        const conn = pc.connectionState;
        const ice = pc.iceConnectionState;
        logRtc('connectionStateChange', {
          transceivers: pc.getTransceivers().map((t) => ({
            mid: t.mid,
            direction: t.direction,
            currentDirection: t.currentDirection,
            senderTrack: describeTrack(t.sender.track),
            receiverTrack: describeTrack(t.receiver.track),
          })),
        });

        if (
          conn === 'connected' ||
          (conn !== 'failed' && conn !== 'closed' && (ice === 'connected' || ice === 'completed'))
        ) {
          clearIceRestartTimer();
          clearConnectTimeout();
          iceRestartAttemptedRef.current = false;
          setConnectionError(null);
          setConnectionStatus('connected');
          refreshRemoteVideoState();
          return;
        }

        if (conn === 'connecting' || ice === 'checking') {
          setConnectionStatus('connecting');
          armHandshakeTimeout(roomId, HANDSHAKE_TIMEOUT_MS);
          return;
        }

        if (conn === 'disconnected' || ice === 'disconnected') {
          setConnectionStatus('reconnecting');
          if (!iceRestartTimerRef.current && roleRef.current === 'caller') {
            iceRestartTimerRef.current = window.setTimeout(() => {
              iceRestartTimerRef.current = null;
              if (
                pcRef.current === pc &&
                activeRoomIdRef.current === roomId &&
                (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected')
              ) {
                pc.restartIce();
                void sendOffer(roomId, pc, true);
              }
            }, 2500);
          }
          armHandshakeTimeout(roomId, ICE_RESTART_TIMEOUT_MS);
          return;
        }

        if (conn === 'failed' || ice === 'failed') {
          clearIceRestartTimer();
          clearConnectTimeout();
          if (!iceRestartAttemptedRef.current && roleRef.current === 'caller') {
            iceRestartAttemptedRef.current = true;
            setConnectionStatus('reconnecting');
            pc.restartIce();
            void sendOffer(roomId, pc, true);
            armHandshakeTimeout(roomId, ICE_RESTART_TIMEOUT_MS);
            return;
          }
          setConnectionStatus('failed');
          setConnectionError(
            'Unable to establish a direct peer-to-peer connection. Check network/TURN settings and retry.'
          );
        }
      };

      pc.onconnectionstatechange = evaluateConnectionState;
      pc.oniceconnectionstatechange = evaluateConnectionState;

      return pc;
    },
    [
      armHandshakeTimeout,
      clearConnectTimeout,
      clearIceRestartTimer,
      closePeerConnection,
      describeStreamTracks,
      describeTrack,
      logRtc,
      refreshRemoteVideoState,
      sendOffer,
      sendWs,
    ]
  );

  const flushPendingIce = useCallback(async (pc: RTCPeerConnection) => {
    const queued = pendingIceRef.current.splice(0);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // ignore stale ICE candidates
      }
    }
  }, []);

  const refreshIceServers = useCallback((token: string | null): Promise<RTCIceServer[]> => {
    if (iceConfigPromiseRef.current) {
      return iceConfigPromiseRef.current;
    }
    const req = fetchIceServers(token)
      .then((servers) => {
        if (mountedRef.current) {
          iceServersRef.current = servers;
          iceServersFetchedAtRef.current = Date.now();
        }
        return servers;
      })
      .finally(() => {
        if (iceConfigPromiseRef.current === req) {
          iceConfigPromiseRef.current = null;
        }
      });
    iceConfigPromiseRef.current = req;
    return req;
  }, []);

  const waitForIceConfig = useCallback(
    async (maxWaitMs = 1500) => {
      const stale =
        iceServersFetchedAtRef.current === 0 ||
        Date.now() - iceServersFetchedAtRef.current > 4 * 60 * 1000;
      const pending =
        iceConfigPromiseRef.current || (stale ? refreshIceServers(sessionTokenRef.current) : null);
      if (!pending) return;
      await Promise.race([
        pending.catch(() => {}),
        new Promise<void>((resolve) => window.setTimeout(resolve, maxWaitMs)),
      ]);
    },
    [refreshIceServers]
  );

  const handleWsMessage = useCallback(
    async (raw: string) => {
      lastActivityAtRef.current = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = typeof msg.type === 'string' ? msg.type : '';

      switch (type) {
        case 'session:ready': {
          if (typeof msg.onlineCount === 'number') {
            setOnlineCount(msg.onlineCount);
          }
          if (typeof msg.sessionToken === 'string') {
            sessionTokenRef.current = msg.sessionToken;
            void refreshIceServers(msg.sessionToken);
          }

          const intent = pendingIntentRef.current;
          if (intent) {
            if (intent.kind === 'find') {
              sendWs({ type: 'match:find' });
            } else if (intent.kind === 'rejoin') {
              sendWs({ type: 'room:rejoin', roomId: intent.roomId });
            }
          } else if (activeRoomIdRef.current) {
            sendWs({ type: 'room:rejoin', roomId: activeRoomIdRef.current });
          }
          break;
        }

        case 'presence:count':
        case 'presence:pong':
          if (typeof msg.onlineCount === 'number') {
            setOnlineCount(msg.onlineCount);
          }
          break;

        case 'room:joined': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          const role = msg.role === 'caller' ? 'caller' : 'callee';
          const peerOnline = Boolean(msg.peerOnline);
          if (!roomId) return;

          pendingIntentRef.current = { kind: 'rejoin', roomId };
          activeRoomIdRef.current = roomId;
          roleRef.current = role;
          setPeerRole(role);
          setActiveRoomId(roomId);
          setMessages([]);
          setConnectionError(null);
          closePeerConnection(roomId);

          if (peerOnline) {
            lastConversationRoomIdRef.current = roomId;
            setConnectionStatus('negotiating');
            armHandshakeTimeout(roomId, HANDSHAKE_TIMEOUT_MS);
            await waitForIceConfig();
            if (activeRoomIdRef.current !== roomId) return;
            const pc = pcRef.current ?? createPeerConnection(roomId, role);
            if (role === 'caller') {
              await sendOffer(roomId, pc, false);
            }
          } else {
            setConnectionStatus('waiting');
          }
          break;
        }

        case 'room:rejoined': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          const role = msg.role === 'caller' ? 'caller' : 'callee';
          const peerOnline = Boolean(msg.peerOnline);
          if (!roomId) return;

          pendingIntentRef.current = { kind: 'rejoin', roomId };
          activeRoomIdRef.current = roomId;
          roleRef.current = role;
          setPeerRole(role);
          setActiveRoomId(roomId);
          setConnectionError(null);

          if (!peerOnline) {
            closePeerConnection();
            setConnectionStatus('waiting');
            break;
          }

          lastConversationRoomIdRef.current = roomId;
          const existingPc = pcRef.current;
          if (!existingPc || existingPc.connectionState === 'failed' || existingPc.connectionState === 'closed') {
            closePeerConnection(roomId);
            setConnectionStatus('negotiating');
            armHandshakeTimeout(roomId, HANDSHAKE_TIMEOUT_MS);
            await waitForIceConfig();
            if (activeRoomIdRef.current !== roomId) return;
            const pc = pcRef.current ?? createPeerConnection(roomId, role);
            if (role === 'caller') {
              await sendOffer(roomId, pc, false);
            }
          } else if (existingPc.connectionState === 'connected') {
            clearConnectTimeout();
            setConnectionStatus('connected');
          } else {
            setConnectionStatus('connecting');
            armHandshakeTimeout(roomId, HANDSHAKE_TIMEOUT_MS);
          }
          break;
        }

        case 'room:peer_joined': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          if (!roomId || activeRoomIdRef.current !== roomId) return;

          lastConversationRoomIdRef.current = roomId;
          setMessages([]);
          setConnectionError(null);
          setConnectionStatus('negotiating');
          onToast('Participant joined');
          closePeerConnection(roomId);
          armHandshakeTimeout(roomId, HANDSHAKE_TIMEOUT_MS);

          await waitForIceConfig();
          if (activeRoomIdRef.current !== roomId) return;
          const role = roleRef.current ?? 'caller';
          const pc = pcRef.current ?? createPeerConnection(roomId, role);
          if (role === 'caller') {
            await sendOffer(roomId, pc, false);
          }
          break;
        }

        case 'room:peer_reconnecting': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          if (activeRoomIdRef.current !== roomId) return;
          setConnectionStatus('reconnecting');
          armHandshakeTimeout(roomId, ICE_RESTART_TIMEOUT_MS);
          break;
        }

        case 'room:peer_rejoined': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          if (!roomId || activeRoomIdRef.current !== roomId) return;
          setConnectionError(null);
          if (roleRef.current === 'caller') {
            const hadExistingPc = Boolean(pcRef.current && pcRef.current.connectionState !== 'closed');
            if (!hadExistingPc) {
              await waitForIceConfig();
              if (activeRoomIdRef.current !== roomId) return;
            }
            const pc =
              hadExistingPc && pcRef.current
                ? pcRef.current
                : createPeerConnection(roomId, 'caller');
            setConnectionStatus('reconnecting');
            armHandshakeTimeout(roomId, ICE_RESTART_TIMEOUT_MS);
            if (hadExistingPc) {
              pc.restartIce();
              await sendOffer(roomId, pc, true, false);
            } else {
              await sendOffer(roomId, pc, false, true);
            }
          }
          break;
        }

        case 'room:peer_left': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          if (activeRoomIdRef.current !== roomId) return;
          const reason = typeof msg.reason === 'string' ? msg.reason : '';
          closePeerConnection();
          setMessages([]);
          setConnectionStatus('waiting');
          if (reason === 'peer_disconnected') {
            onToast('Participant disconnected — waiting for someone new');
          } else if (reason === 'peer_skipped') {
            onToast('Participant skipped — waiting for someone new');
          } else {
            onToast('Participant left — waiting for someone new');
          }
          break;
        }

        case 'rtc:offer': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          const sdp = msg.sdp as RTCSessionDescriptionInit | undefined;
          const freshPc = msg.freshPc === true;
          if (!roomId || !sdp || activeRoomIdRef.current !== roomId) return;

          logRtc('incoming rtc:offer', { freshPc });

          if (freshPc) {
            closePeerConnection(roomId);
          }

          if (freshPc || !pcRef.current) {
            await waitForIceConfig();
            if (activeRoomIdRef.current !== roomId) return;
          }

          const pc =
            !freshPc && pcRef.current
              ? pcRef.current
              : createPeerConnection(roomId, roleRef.current ?? 'callee');

          try {
            if (pc.signalingState !== 'stable') {
              await pc.setLocalDescription({ type: 'rollback' });
            }
            const optimizedSdp = optimizeRemoteOpusSdp(sdp.sdp);
            try {
              await pc.setRemoteDescription(
                new RTCSessionDescription({ type: sdp.type, sdp: optimizedSdp })
              );
            } catch {
              await pc.setRemoteDescription(new RTCSessionDescription(sdp));
            }
            if (activeRoomIdRef.current !== roomId || pcRef.current !== pc) return;

            // Bind the callee's senders directly to the transceivers matched by setRemoteDescription
            // and set direction='sendrecv' BEFORE createAnswer so Peer B transmits media to Peer A.
            const stream = localStreamRef.current;
            const audioTrack = stream?.getAudioTracks()[0] ?? null;
            const videoTrack = stream?.getVideoTracks()[0] ?? null;
            const transceivers = pc.getTransceivers();
            const audioTransceiver =
              transceivers.find(
                (t) => t.receiver.track?.kind === 'audio' || t.sender.track?.kind === 'audio'
              ) ?? null;
            const videoTransceiver =
              transceivers.find(
                (t) => t.receiver.track?.kind === 'video' || t.sender.track?.kind === 'video'
              ) ?? null;

            if (audioTransceiver) {
              if (audioTransceiver.direction !== 'sendrecv' && audioTransceiver.direction !== 'stopped') {
                audioTransceiver.direction = 'sendrecv';
              }
              audioSenderRef.current = audioTransceiver.sender;
              if (stream && typeof audioTransceiver.sender.setStreams === 'function') {
                try {
                  audioTransceiver.sender.setStreams(stream);
                } catch {
                  // ignore setStreams errors
                }
              }
              if (audioTransceiver.sender.track !== audioTrack) {
                await audioTransceiver.sender.replaceTrack(audioTrack).catch(() => {});
              }
              await configureAudioSender(audioTransceiver.sender);
            }

            if (videoTransceiver) {
              if (videoTransceiver.direction !== 'sendrecv' && videoTransceiver.direction !== 'stopped') {
                videoTransceiver.direction = 'sendrecv';
              }
              videoSenderRef.current = videoTransceiver.sender;
              if (stream && typeof videoTransceiver.sender.setStreams === 'function') {
                try {
                  videoTransceiver.sender.setStreams(stream);
                } catch {
                  // ignore setStreams errors
                }
              }
              if (videoTransceiver.sender.track !== videoTrack) {
                await videoTransceiver.sender.replaceTrack(videoTrack).catch(() => {});
              }
            }

            await flushPendingIce(pc);
            const answer = await pc.createAnswer();
            if (activeRoomIdRef.current !== roomId || pcRef.current !== pc) return;
            await pc.setLocalDescription(answer);
            await configureAudioSender(audioSenderRef.current);
            if (activeRoomIdRef.current !== roomId || pcRef.current !== pc) return;

            logRtc('outgoing rtc:answer', {
              localTracks: describeStreamTracks(localStreamRef.current),
              transceivers: pc.getTransceivers().map((t) => ({
                mid: t.mid,
                direction: t.direction,
                currentDirection: t.currentDirection,
                senderTrack: describeTrack(t.sender.track),
                receiverTrack: describeTrack(t.receiver.track),
              })),
            });

            sendWs({
              type: 'rtc:answer',
              roomId,
              sdp: pc.localDescription,
            });
            if (pc.connectionState !== 'connected') {
              setConnectionStatus('connecting');
              armHandshakeTimeout(roomId, HANDSHAKE_TIMEOUT_MS);
            }
          } catch {
            clearConnectTimeout();
            setConnectionStatus('failed');
            setConnectionError('Failed to process incoming connection offer.');
          }
          break;
        }

        case 'rtc:answer': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          const sdp = msg.sdp as RTCSessionDescriptionInit | undefined;
          if (!roomId || !sdp || activeRoomIdRef.current !== roomId) return;

          const pc = pcRef.current;
          if (!pc) return;

          logRtc('incoming rtc:answer');

          try {
            const optimizedSdp = optimizeRemoteOpusSdp(sdp.sdp);
            try {
              await pc.setRemoteDescription(
                new RTCSessionDescription({ type: sdp.type, sdp: optimizedSdp })
              );
            } catch {
              await pc.setRemoteDescription(new RTCSessionDescription(sdp));
            }
            await configureAudioSender(audioSenderRef.current);
            if (activeRoomIdRef.current !== roomId || pcRef.current !== pc) return;
            await flushPendingIce(pc);
            logRtc('applied rtc:answer', {
              transceivers: pc.getTransceivers().map((t) => ({
                mid: t.mid,
                direction: t.direction,
                currentDirection: t.currentDirection,
                senderTrack: describeTrack(t.sender.track),
                receiverTrack: describeTrack(t.receiver.track),
              })),
            });
            if (pc.connectionState !== 'connected') {
              setConnectionStatus('connecting');
              armHandshakeTimeout(roomId, HANDSHAKE_TIMEOUT_MS);
            }
          } catch {
            clearConnectTimeout();
            setConnectionStatus('failed');
            setConnectionError('Failed to finalize connection handshake.');
          }
          break;
        }

        case 'rtc:ice': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          const candidate = msg.candidate as RTCIceCandidateInit | undefined;
          if (!roomId || !candidate || activeRoomIdRef.current !== roomId) return;

          const pc = pcRef.current;
          logRtc('incoming rtc:ice', {
            sdpMid: candidate.sdpMid ?? null,
            queued: !(pc && pc.remoteDescription),
          });
          if (pc && pc.remoteDescription) {
            try {
              await pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch {
              // ignore stale ICE candidate
            }
          } else {
            if (pendingIceRoomIdRef.current !== roomId) {
              pendingIceRef.current = [];
              pendingIceRoomIdRef.current = roomId;
            }
            pendingIceRef.current.push(candidate);
          }
          break;
        }

        case 'room:ended': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          if (activeRoomIdRef.current && roomId && activeRoomIdRef.current !== roomId) {
            return;
          }
          const reason = typeof msg.reason === 'string' ? msg.reason : '';
          closePeerConnection();
          pendingIntentRef.current = null;
          activeRoomIdRef.current = null;
          roleRef.current = null;
          setPeerRole(null);
          setActiveRoomId(null);
          setMessages([]);
          setConnectionStatus('failed');

          if (reason === 'room_expired') {
            setConnectionError('Session expired due to inactivity or server restart.');
          } else {
            setConnectionError('Connection session ended.');
          }
          break;
        }

        case 'chat:message': {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          if (activeRoomIdRef.current !== roomId) return;
          const id = typeof msg.id === 'string' ? msg.id : `msg_${Date.now()}`;
          const sender = msg.sender === 'you' ? 'you' : 'peer';
          const body = typeof msg.body === 'string' ? msg.body : '';
          const timestamp = typeof msg.timestamp === 'string' ? msg.timestamp : '';
          if (!body) return;

          setMessages((prev) => {
            if (prev.some((m) => m.id === id)) return prev;
            return [...prev, { id, sender, body, timestamp }];
          });
          break;
        }

        case 'moderation:reported':
          onToast('Safety report saved');
          break;

        case 'error': {
          const code = typeof msg.code === 'string' ? msg.code : '';
          const errMessage = typeof msg.message === 'string' ? msg.message : 'Connection error.';
          if (code === 'ROOM_NOT_FOUND' || code === 'UNAUTHORIZED_ROOM') {
            pendingIntentRef.current = null;
            setConnectionStatus('failed');
            setConnectionError(errMessage);
          }
          if (code !== 'UNAUTHORIZED_ROOM') {
            onToast(errMessage);
          }
          break;
        }
      }
    },
    [
      armHandshakeTimeout,
      clearConnectTimeout,
      closePeerConnection,
      createPeerConnection,
      describeStreamTracks,
      describeTrack,
      flushPendingIce,
      logRtc,
      onToast,
      refreshIceServers,
      sendOffer,
      sendWs,
      waitForIceConfig,
    ]
  );

  // Persistent WebSocket lifecycle with exponential backoff + heartbeat watchdog
  useEffect(() => {
    mountedRef.current = true;
    void refreshIceServers(sessionTokenRef.current);

    const connect = () => {
      if (!mountedRef.current) return;
      const ws = new WebSocket(buildWebSocketUrl(sessionTokenRef.current));
      wsRef.current = ws;

      ws.onopen = () => {
        if (!mountedRef.current) return;
        reconnectAttemptsRef.current = 0;
        lastActivityAtRef.current = Date.now();
        setWsConnected(true);
      };

      ws.onmessage = (event) => {
        void handleWsMessage(String(event.data));
      };

      ws.onclose = () => {
        if (!mountedRef.current) return;
        setWsConnected(false);
        wsRef.current = null;

        if (activeRoomIdRef.current) {
          setConnectionStatus((prev) =>
            prev === 'failed' || prev === 'idle' ? prev : 'reconnecting'
          );
        }

        if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
        const attempt = Math.min(reconnectAttemptsRef.current, 5);
        reconnectAttemptsRef.current += 1;
        const delayMs = Math.min(1000 * Math.pow(1.6, attempt), 10_000);
        reconnectTimerRef.current = window.setTimeout(connect, delayMs);
      };
    };

    connect();

    heartbeatTimerRef.current = window.setInterval(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (Date.now() - lastActivityAtRef.current > HEARTBEAT_TIMEOUT_MS) {
          ws.close(4000, 'Heartbeat timeout');
          return;
        }
        sendWs({ type: 'presence:ping' });
      }
    }, HEARTBEAT_SEND_INTERVAL_MS);

    const handlePageHide = () => {
      if (activeRoomIdRef.current) {
        sendWs({ type: 'room:leave' });
      }
    };
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      mountedRef.current = false;
      window.removeEventListener('pagehide', handlePageHide);
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      if (heartbeatTimerRef.current) window.clearInterval(heartbeatTimerRef.current);
      closePeerConnection();
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [closePeerConnection, handleWsMessage, refreshIceServers, sendWs]);

  const ensureFreshIceConfig = useCallback(() => {
    if (
      iceServersFetchedAtRef.current === 0 ||
      Date.now() - iceServersFetchedAtRef.current > 4 * 60 * 1000
    ) {
      void refreshIceServers(sessionTokenRef.current);
    }
  }, [refreshIceServers]);

  const startSession = useCallback(() => {
    ensureFreshIceConfig();
    closePeerConnection();
    activeRoomIdRef.current = null;
    lastConversationRoomIdRef.current = null;
    roleRef.current = null;
    setPeerRole(null);
    setActiveRoomId(null);
    setMessages([]);
    setConnectionError(null);
    setConnectionStatus('waiting');
    pendingIntentRef.current = { kind: 'find' };
    sendWs({ type: 'match:find' });
  }, [closePeerConnection, ensureFreshIceConfig, sendWs]);

  const skipMatch = useCallback(() => {
    ensureFreshIceConfig();
    closePeerConnection();
    activeRoomIdRef.current = null;
    lastConversationRoomIdRef.current = null;
    roleRef.current = null;
    setPeerRole(null);
    setActiveRoomId(null);
    setMessages([]);
    setConnectionError(null);
    setConnectionStatus('waiting');
    pendingIntentRef.current = { kind: 'find' };
    sendWs({ type: 'match:skip' });
  }, [closePeerConnection, ensureFreshIceConfig, sendWs]);

  const retryConnection = useCallback(() => {
    const roomId = activeRoomIdRef.current;
    if (!roomId) {
      startSession();
      return;
    }

    setConnectionError(null);
    if (pcRef.current && roleRef.current === 'caller') {
      iceRestartAttemptedRef.current = false;
      setConnectionStatus('reconnecting');
      pcRef.current.restartIce();
      armHandshakeTimeout(roomId, ICE_RESTART_TIMEOUT_MS);
      void sendOffer(roomId, pcRef.current, true);
    } else {
      setConnectionStatus('reconnecting');
      armHandshakeTimeout(roomId, ICE_RESTART_TIMEOUT_MS);
      sendWs({ type: 'room:rejoin', roomId });
    }
  }, [armHandshakeTimeout, sendOffer, sendWs, startSession]);

  const leaveSession = useCallback(() => {
    pendingIntentRef.current = null;
    activeRoomIdRef.current = null;
    lastConversationRoomIdRef.current = null;
    roleRef.current = null;
    closePeerConnection();
    setPeerRole(null);
    setActiveRoomId(null);
    setMessages([]);
    setConnectionError(null);
    setConnectionStatus('idle');
    sendWs({ type: 'room:leave' });
  }, [closePeerConnection, sendWs]);

  const sendChatMessage = useCallback(
    (body: string) => {
      const roomId = activeRoomIdRef.current;
      const trimmed = body.trim();
      if (!roomId || !trimmed) return;
      sendWs({
        type: 'chat:send',
        roomId,
        body: trimmed,
      });
    },
    [sendWs]
  );

  const reportPeer = useCallback(
    (reason: string, details: string) => {
      const targetRoomId = lastConversationRoomIdRef.current || activeRoomIdRef.current;
      sendWs({
        type: 'moderation:report',
        roomId: targetRoomId,
        reason,
        details,
      });
    },
    [sendWs]
  );

  return {
    wsConnected,
    onlineCount,
    matchStatus: connectionStatus,
    connectionError,
    activeRoomId,
    peerRole,
    remoteStream,
    remoteHasVideo,
    messages,
    syncLocalStream,
    startSession,
    skipMatch,
    retryConnection,
    leaveSession,
    sendChatMessage,
    reportPeer,
  };
}
