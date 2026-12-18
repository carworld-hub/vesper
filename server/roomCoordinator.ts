import crypto from 'node:crypto';
import type { WebSocket, WebSocketServer } from 'ws';
import {
  generateInviteToken,
  generateParticipantId,
  generateRoomId,
  hashSecret,
  isValidInviteToken,
  isValidRoomId,
  signParticipantToken,
  SlidingWindowLimiter,
  timingSafeEqualHex,
  verifyParticipantToken,
} from './security.ts';
import { DurableRoomStore, type PersistedPrivateRoom } from './store.ts';

export type RoomRole = 'caller' | 'callee';

interface LiveSession {
  socketId: string;
  participantId: string;
  ws: WebSocket;
  activeRoomId: string | null;
  isAlive: boolean;
  connectedAt: number;
}

const HEARTBEAT_INTERVAL_MS = 15_000;
const ROOM_SWEEP_INTERVAL_MS = 30_000;
const DISCONNECT_GRACE_MS = 15_000;
const WAITING_ROOM_TTL_MS = 30 * 60 * 1000;
const ACTIVE_IDLE_TTL_MS = 2 * 60 * 60 * 1000;

const MAX_CHAT_LENGTH = 1000;
const MAX_SDP_LENGTH = 65_536;
const MAX_ICE_LENGTH = 8_192;

function safeSend(ws: WebSocket | undefined, payload: Record<string, unknown>): void {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

export class PrivateRoomCoordinator {
  private readonly store: DurableRoomStore;
  private sessionsBySocketId = new Map<string, LiveSession>();
  private socketIdByParticipantId = new Map<string, string>();
  private graceTimers = new Map<string, NodeJS.Timeout>();
  private skipCooldowns = new Map<string, Map<string, number>>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  private readonly roomActionLimiter = new SlidingWindowLimiter(60_000, 30);
  private readonly chatLimiter = new SlidingWindowLimiter(10_000, 20);
  private readonly signalLimiter = new SlidingWindowLimiter(10_000, 180);
  private readonly reportLimiter = new SlidingWindowLimiter(60_000, 10);

  constructor(store?: DurableRoomStore) {
    this.store = store || new DurableRoomStore();
    for (const room of this.store.getAllRooms()) {
      if (room.status === 'active') {
        room.status = room.guestParticipantId ? 'active' : 'waiting';
      }
    }
  }

  public startMaintenance(wss: WebSocketServer): void {
    this.heartbeatTimer = setInterval(() => {
      for (const [socketId, session] of this.sessionsBySocketId.entries()) {
        if (!session.isAlive || session.ws.readyState !== 1) {
          this.handleDisconnect(socketId, wss);
          try {
            session.ws.terminate();
          } catch {
            // ignore terminate errors
          }
          continue;
        }
        session.isAlive = false;
        try {
          session.ws.ping();
        } catch {
          this.handleDisconnect(socketId, wss);
        }
      }
      this.broadcastOnlineCount(wss);
    }, HEARTBEAT_INTERVAL_MS);

    this.sweepTimer = setInterval(() => {
      const expired = this.store.pruneExpiredRooms(WAITING_ROOM_TTL_MS, ACTIVE_IDLE_TTL_MS);
      for (const room of expired) {
        this.notifyParticipant(room.hostParticipantId, {
          type: 'room:ended',
          roomId: room.roomId,
          reason: 'room_expired',
        });
        if (room.guestParticipantId) {
          this.notifyParticipant(room.guestParticipantId, {
            type: 'room:ended',
            roomId: room.roomId,
            reason: 'room_expired',
          });
        }
        this.clearParticipantRoomBinding(room.hostParticipantId, room.roomId);
        if (room.guestParticipantId) {
          this.clearParticipantRoomBinding(room.guestParticipantId, room.roomId);
        }
      }
    }, ROOM_SWEEP_INTERVAL_MS);
  }

  public stopMaintenance(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const timer of this.graceTimers.values()) {
      clearTimeout(timer);
    }
    this.graceTimers.clear();
    this.store.flushNow();
  }

  public getOnlineCount(): number {
    let count = 0;
    for (const session of this.sessionsBySocketId.values()) {
      if (session.ws.readyState === 1) {
        count += 1;
      }
    }
    return count;
  }

  public getActiveRoomCount(): number {
    let count = 0;
    for (const room of this.store.getAllRooms()) {
      if (room.status !== 'ended') {
        count += 1;
      }
    }
    return count;
  }

  public registerConnection(
    ws: WebSocket,
    wss: WebSocketServer,
    rawToken?: string | null
  ): string {
    const verifiedPid = verifyParticipantToken(rawToken);
    const participantId = verifiedPid || generateParticipantId();
    const sessionToken = signParticipantToken(participantId);
    const socketId = `sock_${crypto.randomUUID()}`;

    const prevSocketId = this.socketIdByParticipantId.get(participantId);
    let carriedRoomId: string | null = null;
    if (prevSocketId) {
      const prevSession = this.sessionsBySocketId.get(prevSocketId);
      if (prevSession) {
        carriedRoomId = prevSession.activeRoomId;
        this.sessionsBySocketId.delete(prevSocketId);
        try {
          prevSession.ws.close(4001, 'Superseded by newer connection');
        } catch {
          // ignore close errors
        }
      }
    }

    this.cancelGraceTimer(participantId);

    const session: LiveSession = {
      socketId,
      participantId,
      ws,
      activeRoomId: carriedRoomId,
      isAlive: true,
      connectedAt: Date.now(),
    };

    this.sessionsBySocketId.set(socketId, session);
    this.socketIdByParticipantId.set(participantId, socketId);

    ws.on('pong', () => {
      session.isAlive = true;
    });

    safeSend(ws, {
      type: 'session:ready',
      participantId,
      sessionToken,
      onlineCount: this.getOnlineCount(),
    });

    this.broadcastOnlineCount(wss);
    return socketId;
  }

  public handleMessage(socketId: string, rawData: string, wss: WebSocketServer): void {
    const session = this.sessionsBySocketId.get(socketId);
    if (!session) return;

    session.isAlive = true;

    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawData);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      safeSend(session.ws, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'Malformed signaling message.',
      });
      return;
    }

    const type = typeof msg.type === 'string' ? msg.type : '';

    switch (type) {
      case 'presence:ping':
        safeSend(session.ws, {
          type: 'presence:pong',
          onlineCount: this.getOnlineCount(),
        });
        break;

      case 'match:find':
        this.handleFindMatch(session);
        break;

      case 'match:skip':
        this.handleSkipMatch(session);
        break;

      case 'room:create':
        this.handleCreateRoom(session);
        break;

      case 'room:join':
        this.handleJoinRoom(session, msg);
        break;

      case 'room:rejoin':
        this.handleRejoinRoom(session, msg);
        break;

      case 'room:leave':
        this.handleLeaveRoom(session);
        break;

      case 'rtc:offer':
      case 'rtc:answer':
      case 'rtc:ice':
        this.relayRtcSignal(session, type, msg);
        break;

      case 'chat:send':
        this.handleChatSend(session, msg);
        break;

      case 'moderation:report':
        this.handleReport(session, msg);
        break;

      default:
        safeSend(session.ws, {
          type: 'error',
          code: 'UNKNOWN_EVENT',
          message: 'Unsupported action requested.',
        });
        break;
    }

    if (
      type === 'match:find' ||
      type === 'match:skip' ||
      type === 'room:create' ||
      type === 'room:join' ||
      type === 'room:leave'
    ) {
      this.broadcastOnlineCount(wss);
    }
  }

  public handleDisconnect(socketId: string, wss?: WebSocketServer): void {
    const session = this.sessionsBySocketId.get(socketId);
    if (!session) return;

    this.sessionsBySocketId.delete(socketId);

    const activeSocketForPid = this.socketIdByParticipantId.get(session.participantId);
    if (activeSocketForPid !== socketId) {
      if (wss) this.broadcastOnlineCount(wss);
      return;
    }

    this.socketIdByParticipantId.delete(session.participantId);

    const roomId = session.activeRoomId;
    if (roomId) {
      const room = this.store.getRoom(roomId);
      if (room && room.status !== 'ended') {
        const peerId = this.getPeerId(room, session.participantId);
        if (peerId) {
          this.notifyParticipant(peerId, {
            type: 'room:peer_reconnecting',
            roomId,
          });
        }
        this.startGraceTimer(session.participantId, roomId);
      }
    }

    if (wss) {
      this.broadcastOnlineCount(wss);
    }
  }

  private startGraceTimer(participantId: string, roomId: string): void {
    this.cancelGraceTimer(participantId);
    const timer = setTimeout(() => {
      this.graceTimers.delete(participantId);
      if (this.socketIdByParticipantId.has(participantId)) {
        return;
      }
      const room = this.store.getRoom(roomId);
      if (!room || room.status === 'ended') {
        return;
      }
      this.removeParticipantFromRoom(room, participantId, 'disconnected');
    }, DISCONNECT_GRACE_MS);
    this.graceTimers.set(participantId, timer);
  }

  private cancelGraceTimer(participantId: string): void {
    const timer = this.graceTimers.get(participantId);
    if (timer) {
      clearTimeout(timer);
      this.graceTimers.delete(participantId);
    }
  }

  private broadcastOnlineCount(wss: WebSocketServer): void {
    const onlineCount = this.getOnlineCount();
    const payload = JSON.stringify({
      type: 'presence:count',
      onlineCount,
    });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  }

  private addSkipCooldown(a: string, b: string, durationMs = 15_000): void {
    const expiresAt = Date.now() + durationMs;
    const mapA = this.skipCooldowns.get(a) || new Map<string, number>();
    mapA.set(b, expiresAt);
    this.skipCooldowns.set(a, mapA);

    const mapB = this.skipCooldowns.get(b) || new Map<string, number>();
    mapB.set(a, expiresAt);
    this.skipCooldowns.set(b, mapB);
  }

  private hasSkipCooldown(a: string, b: string): boolean {
    const now = Date.now();
    const mapA = this.skipCooldowns.get(a);
    if (!mapA) return false;
    for (const [peerId, expiresAt] of mapA.entries()) {
      if (expiresAt <= now) {
        mapA.delete(peerId);
      }
    }
    if (mapA.size === 0) {
      this.skipCooldowns.delete(a);
      return false;
    }
    const exp = mapA.get(b);
    return typeof exp === 'number' && exp > now;
  }

  private findOpenWaitingRoom(excludeParticipantId: string): {
    room: PersistedPrivateRoom;
    hostSession: LiveSession;
  } | null {
    const candidates = this.store
      .getAllRooms()
      .filter(
        (room) =>
          room.status === 'waiting' &&
          !room.locked &&
          room.guestParticipantId === null &&
          room.hostParticipantId !== excludeParticipantId &&
          !room.blockedParticipantIds.includes(excludeParticipantId) &&
          !this.store.isBlockedBetween(room.hostParticipantId, excludeParticipantId) &&
          !this.hasSkipCooldown(excludeParticipantId, room.hostParticipantId)
      )
      .sort((a, b) => a.createdAt - b.createdAt);

    for (const room of candidates) {
      const hostSocketId = this.socketIdByParticipantId.get(room.hostParticipantId);
      if (!hostSocketId) continue;
      const hostSession = this.sessionsBySocketId.get(hostSocketId);
      if (
        hostSession &&
        hostSession.ws.readyState === 1 &&
        hostSession.activeRoomId === room.roomId
      ) {
        return { room, hostSession };
      }
    }

    return null;
  }

  private enqueueWaitingSession(session: LiveSession): void {
    if (session.ws.readyState !== 1) return;

    if (session.activeRoomId) {
      const existing = this.store.getRoom(session.activeRoomId);
      if (existing && existing.status !== 'ended') {
        if (
          existing.status === 'waiting' &&
          existing.hostParticipantId === session.participantId &&
          !existing.guestParticipantId
        ) {
          // Check if another waiting user appeared while we were waiting
          const otherWaiting = this.findOpenWaitingRoom(session.participantId);
          if (!otherWaiting) {
            existing.lastActivityAt = Date.now();
            this.store.saveRoom(existing);
            safeSend(session.ws, {
              type: 'room:joined',
              roomId: existing.roomId,
              role: 'caller' satisfies RoomRole,
              locked: existing.locked,
              peerOnline: false,
            });
            return;
          }
          // Close our empty waiting room so we can pair into otherWaiting immediately
          existing.status = 'ended';
          existing.updatedAt = Date.now();
          this.store.saveRoom(existing, true);
          session.activeRoomId = null;
        } else {
          this.removeParticipantFromRoom(existing, session.participantId, 'left');
        }
      } else {
        session.activeRoomId = null;
      }
    }

    const match = this.findOpenWaitingRoom(session.participantId);
    const now = Date.now();

    if (match) {
      const { room, hostSession } = match;
      room.guestParticipantId = session.participantId;
      room.status = 'active';
      room.updatedAt = now;
      room.lastActivityAt = now;
      session.activeRoomId = room.roomId;
      this.store.saveRoom(room, true);

      safeSend(session.ws, {
        type: 'room:joined',
        roomId: room.roomId,
        role: 'callee' satisfies RoomRole,
        locked: room.locked,
        peerOnline: true,
      });

      safeSend(hostSession.ws, {
        type: 'room:peer_joined',
        roomId: room.roomId,
        role: 'callee' satisfies RoomRole,
      });
      return;
    }

    const roomId = generateRoomId();
    const room: PersistedPrivateRoom = {
      roomId,
      hostParticipantId: session.participantId,
      guestParticipantId: null,
      inviteTokenHash: hashSecret(generateInviteToken()),
      locked: false,
      status: 'waiting',
      blockedParticipantIds: [],
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    };

    session.activeRoomId = roomId;
    this.store.saveRoom(room, true);

    safeSend(session.ws, {
      type: 'room:joined',
      roomId,
      role: 'caller' satisfies RoomRole,
      locked: false,
      peerOnline: false,
    });
  }

  private handleFindMatch(session: LiveSession): void {
    if (!this.roomActionLimiter.allow(session.participantId)) {
      safeSend(session.ws, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'Too many requests. Please wait a moment.',
      });
      return;
    }
    this.enqueueWaitingSession(session);
  }

  private handleSkipMatch(session: LiveSession): void {
    if (!this.roomActionLimiter.allow(session.participantId)) {
      safeSend(session.ws, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'Too many skip requests. Please wait a moment.',
      });
      return;
    }

    const roomId = session.activeRoomId;
    if (!roomId) {
      this.enqueueWaitingSession(session);
      return;
    }

    const room = this.store.getRoom(roomId);
    if (!room || room.status === 'ended') {
      session.activeRoomId = null;
      this.enqueueWaitingSession(session);
      return;
    }

    const peerId = this.getPeerId(room, session.participantId);
    if (!peerId) {
      this.enqueueWaitingSession(session);
      return;
    }

    // Record skip cooldown so the two participants don't bounce straight back to each other
    this.addSkipCooldown(session.participantId, peerId, 15_000);

    // End the current room cleanly before re-pairing
    this.clearParticipantRoomBinding(session.participantId, room.roomId);
    this.cancelGraceTimer(session.participantId);
    this.clearParticipantRoomBinding(peerId, room.roomId);
    this.cancelGraceTimer(peerId);

    room.status = 'ended';
    room.updatedAt = Date.now();
    this.store.saveRoom(room, true);

    // Give the skipping user priority to pair with another waiting user immediately
    this.enqueueWaitingSession(session);

    // Notify skipped peer and re-queue them cleanly into waiting (or match with a 4th user if waiting)
    const peerSocketId = this.socketIdByParticipantId.get(peerId);
    const peerSession = peerSocketId ? this.sessionsBySocketId.get(peerSocketId) : undefined;
    if (peerSession && peerSession.ws.readyState === 1) {
      safeSend(peerSession.ws, {
        type: 'room:peer_left',
        roomId: room.roomId,
        reason: 'peer_skipped',
      });
      this.enqueueWaitingSession(peerSession);
    }
  }

  private handleCreateRoom(session: LiveSession): void {
    this.handleFindMatch(session);
  }

  private handleJoinRoom(session: LiveSession, msg: Record<string, unknown>): void {
    if (!this.roomActionLimiter.allow(session.participantId)) {
      safeSend(session.ws, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'Too many join attempts. Please wait a moment.',
      });
      return;
    }

    const roomId = msg.roomId;
    const inviteToken = msg.inviteToken;

    if (!isValidRoomId(roomId)) {
      safeSend(session.ws, {
        type: 'error',
        code: 'INVALID_INVITE',
        message: 'Invalid room ID.',
      });
      return;
    }

    const room = this.store.getRoom(roomId);
    if (!room || room.status === 'ended') {
      safeSend(session.ws, {
        type: 'error',
        code: 'ROOM_NOT_FOUND',
        message: 'This room has ended or does not exist.',
      });
      return;
    }

    const isHost = room.hostParticipantId === session.participantId;
    const isExistingGuest = room.guestParticipantId === session.participantId;

    if (!isHost && !isExistingGuest) {
      if (!isValidInviteToken(inviteToken)) {
        safeSend(session.ws, {
          type: 'error',
          code: 'INVALID_INVITE',
          message: 'A valid token is required.',
        });
        return;
      }

      const providedHash = hashSecret(inviteToken);
      if (!timingSafeEqualHex(providedHash, room.inviteTokenHash)) {
        safeSend(session.ws, {
          type: 'error',
          code: 'INVALID_INVITE',
          message: 'Room token is invalid.',
        });
        return;
      }

      if (room.guestParticipantId && room.guestParticipantId !== session.participantId) {
        const guestConnected =
          this.socketIdByParticipantId.has(room.guestParticipantId) ||
          this.graceTimers.has(room.guestParticipantId);
        if (guestConnected) {
          safeSend(session.ws, {
            type: 'error',
            code: 'ROOM_FULL',
            message: 'This room already has two participants.',
          });
          return;
        }
      }
    }

    if (session.activeRoomId && session.activeRoomId !== roomId) {
      const prevRoom = this.store.getRoom(session.activeRoomId);
      if (prevRoom && prevRoom.status !== 'ended') {
        this.removeParticipantFromRoom(prevRoom, session.participantId, 'left');
      }
    }

    const now = Date.now();
    if (!isHost) {
      room.guestParticipantId = session.participantId;
      room.status = 'active';
    }
    room.updatedAt = now;
    room.lastActivityAt = now;
    session.activeRoomId = roomId;
    this.store.saveRoom(room, true);

    const role: RoomRole = isHost ? 'caller' : 'callee';
    const peerId = this.getPeerId(room, session.participantId);
    const peerOnline = Boolean(peerId && this.socketIdByParticipantId.has(peerId));

    safeSend(session.ws, {
      type: 'room:joined',
      roomId,
      role,
      locked: room.locked,
      peerOnline,
    });

    if (peerId && peerOnline) {
      this.notifyParticipant(peerId, {
        type: 'room:peer_joined',
        roomId,
        role: isHost ? 'callee' : 'caller',
      });
    }
  }

  private handleRejoinRoom(session: LiveSession, msg: Record<string, unknown>): void {
    const roomId = msg.roomId;
    if (!isValidRoomId(roomId)) {
      safeSend(session.ws, {
        type: 'error',
        code: 'ROOM_NOT_FOUND',
        message: 'Could not rejoin room: invalid room ID.',
      });
      return;
    }

    const room = this.store.getRoom(roomId);
    if (!room || room.status === 'ended') {
      session.activeRoomId = null;
      safeSend(session.ws, {
        type: 'room:ended',
        roomId,
        reason: 'room_expired',
      });
      return;
    }

    const isHost = room.hostParticipantId === session.participantId;
    const isGuest = room.guestParticipantId === session.participantId;
    if (!isHost && !isGuest) {
      safeSend(session.ws, {
        type: 'error',
        code: 'UNAUTHORIZED_ROOM',
        message: 'Your session is not authorized for this room.',
      });
      return;
    }

    this.cancelGraceTimer(session.participantId);
    session.activeRoomId = roomId;
    room.lastActivityAt = Date.now();
    this.store.saveRoom(room);

    // If alone in waiting room, check if someone else is already waiting to pair immediately
    if (room.status === 'waiting' && !room.guestParticipantId) {
      const otherWaiting = this.findOpenWaitingRoom(session.participantId);
      if (otherWaiting) {
        this.enqueueWaitingSession(session);
        return;
      }
    }

    const peerId = this.getPeerId(room, session.participantId);
    const peerOnline = Boolean(peerId && this.socketIdByParticipantId.has(peerId));

    safeSend(session.ws, {
      type: 'room:rejoined',
      roomId,
      role: isHost ? ('caller' satisfies RoomRole) : ('callee' satisfies RoomRole),
      locked: room.locked,
      peerOnline,
    });

    if (peerId && peerOnline) {
      this.notifyParticipant(peerId, {
        type: 'room:peer_rejoined',
        roomId,
      });
    }
  }

  private handleLeaveRoom(session: LiveSession): void {
    const roomId = session.activeRoomId;
    session.activeRoomId = null;
    if (!roomId) return;

    const room = this.store.getRoom(roomId);
    if (!room || room.status === 'ended') return;
    this.removeParticipantFromRoom(room, session.participantId, 'left');
  }

  private removeParticipantFromRoom(
    room: PersistedPrivateRoom,
    leavingParticipantId: string,
    mode: 'left' | 'disconnected'
  ): void {
    const now = Date.now();
    const remainingPeerId = this.getPeerId(room, leavingParticipantId);

    this.clearParticipantRoomBinding(leavingParticipantId, room.roomId);
    this.cancelGraceTimer(leavingParticipantId);

    room.status = 'ended';
    room.updatedAt = now;
    this.store.saveRoom(room, true);

    if (remainingPeerId) {
      this.clearParticipantRoomBinding(remainingPeerId, room.roomId);
      this.cancelGraceTimer(remainingPeerId);

      const peerSocketId = this.socketIdByParticipantId.get(remainingPeerId);
      const peerSession = peerSocketId
        ? this.sessionsBySocketId.get(peerSocketId)
        : undefined;

      if (peerSession && peerSession.ws.readyState === 1) {
        safeSend(peerSession.ws, {
          type: 'room:peer_left',
          roomId: room.roomId,
          reason: mode === 'disconnected' ? 'peer_disconnected' : 'peer_left',
        });
        this.enqueueWaitingSession(peerSession);
      }
    }
  }

  private clearParticipantRoomBinding(participantId: string, roomId: string): void {
    const socketId = this.socketIdByParticipantId.get(participantId);
    if (!socketId) return;
    const sess = this.sessionsBySocketId.get(socketId);
    if (sess && sess.activeRoomId === roomId) {
      sess.activeRoomId = null;
    }
  }

  private getPeerId(room: PersistedPrivateRoom, participantId: string): string | null {
    if (room.hostParticipantId === participantId) {
      return room.guestParticipantId;
    }
    if (room.guestParticipantId === participantId) {
      return room.hostParticipantId;
    }
    return null;
  }

  private notifyParticipant(participantId: string, payload: Record<string, unknown>): void {
    const socketId = this.socketIdByParticipantId.get(participantId);
    if (!socketId) return;
    const session = this.sessionsBySocketId.get(socketId);
    safeSend(session?.ws, payload);
  }

  private getAuthorizedRoomPeer(
    session: LiveSession,
    requestedRoomId: unknown
  ): { room: PersistedPrivateRoom; peerId: string; peerWs: WebSocket } | null {
    if (!isValidRoomId(requestedRoomId) || session.activeRoomId !== requestedRoomId) {
      return null;
    }

    const room = this.store.getRoom(requestedRoomId);
    if (!room || room.status !== 'active') {
      return null;
    }

    const peerId = this.getPeerId(room, session.participantId);
    if (!peerId) {
      return null;
    }

    const peerSocketId = this.socketIdByParticipantId.get(peerId);
    if (!peerSocketId) return null;
    const peerSession = this.sessionsBySocketId.get(peerSocketId);
    if (!peerSession || peerSession.ws.readyState !== 1 || peerSession.activeRoomId !== room.roomId) {
      return null;
    }

    return { room, peerId, peerWs: peerSession.ws };
  }

  private relayRtcSignal(
    session: LiveSession,
    signalType: 'rtc:offer' | 'rtc:answer' | 'rtc:ice',
    msg: Record<string, unknown>
  ): void {
    if (!this.signalLimiter.allow(session.participantId)) {
      return;
    }

    const match = this.getAuthorizedRoomPeer(session, msg.roomId);
    if (!match) {
      safeSend(session.ws, {
        type: 'error',
        code: 'UNAUTHORIZED_ROOM',
        message: 'Signaling rejected: room is inactive or participant is not authorized.',
      });
      return;
    }

    match.room.lastActivityAt = Date.now();
    this.store.saveRoom(match.room);

    if (signalType === 'rtc:offer' || signalType === 'rtc:answer') {
      const sdp = msg.sdp;
      if (
        !sdp ||
        typeof sdp !== 'object' ||
        Array.isArray(sdp) ||
        JSON.stringify(sdp).length > MAX_SDP_LENGTH
      ) {
        return;
      }
      safeSend(match.peerWs, {
        type: signalType,
        roomId: match.room.roomId,
        sdp,
        ...(signalType === 'rtc:offer' && msg.freshPc === true ? { freshPc: true } : {}),
      });
      return;
    }

    const candidate = msg.candidate;
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate) ||
      JSON.stringify(candidate).length > MAX_ICE_LENGTH
    ) {
      return;
    }
    safeSend(match.peerWs, {
      type: 'rtc:ice',
      roomId: match.room.roomId,
      candidate,
    });
  }

  private handleChatSend(session: LiveSession, msg: Record<string, unknown>): void {
    if (!this.chatLimiter.allow(session.participantId)) {
      safeSend(session.ws, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'You are sending messages too quickly.',
      });
      return;
    }

    const match = this.getAuthorizedRoomPeer(session, msg.roomId);
    if (!match) {
      safeSend(session.ws, {
        type: 'error',
        code: 'UNAUTHORIZED_ROOM',
        message: 'Cannot send messages until a participant has joined.',
      });
      return;
    }

    if (typeof msg.body !== 'string') return;
    const body = msg.body.trim();
    if (!body || body.length > MAX_CHAT_LENGTH) {
      return;
    }

    match.room.lastActivityAt = Date.now();
    this.store.saveRoom(match.room);

    const id = `msg_${crypto.randomUUID()}`;
    const now = new Date();
    const timestamp = `${String(now.getHours()).padStart(2, '0')}:${String(
      now.getMinutes()
    ).padStart(2, '0')}`;

    safeSend(session.ws, {
      type: 'chat:message',
      roomId: match.room.roomId,
      id,
      sender: 'you',
      body,
      timestamp,
    });

    safeSend(match.peerWs, {
      type: 'chat:message',
      roomId: match.room.roomId,
      id,
      sender: 'peer',
      body,
      timestamp,
    });
  }

  private handleReport(session: LiveSession, msg: Record<string, unknown>): void {
    if (!this.reportLimiter.allow(session.participantId)) {
      safeSend(session.ws, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'Too many reports submitted. Please wait a moment.',
      });
      return;
    }

    const roomId = isValidRoomId(msg.roomId) ? msg.roomId : session.activeRoomId;
    if (!roomId) {
      safeSend(session.ws, {
        type: 'error',
        code: 'UNAUTHORIZED_ROOM',
        message: 'Reports must reference an active room session.',
      });
      return;
    }

    const room = this.store.getRoom(roomId);
    if (
      !room ||
      (room.hostParticipantId !== session.participantId &&
        room.guestParticipantId !== session.participantId)
    ) {
      safeSend(session.ws, {
        type: 'error',
        code: 'UNAUTHORIZED_ROOM',
        message: 'You can only submit reports for rooms you participated in.',
      });
      return;
    }

    const reason = typeof msg.reason === 'string' ? msg.reason.trim().slice(0, 120) : '';
    const details = typeof msg.details === 'string' ? msg.details.trim().slice(0, 500) : '';
    if (reason.length < 3) {
      return;
    }

    const reportId = `rep_${crypto.randomUUID()}`;
    this.store.addReport({
      id: reportId,
      roomId: room.roomId,
      reporterParticipantId: session.participantId,
      reportedParticipantId: this.getPeerId(room, session.participantId),
      reason,
      details,
      createdAt: new Date().toISOString(),
    });

    safeSend(session.ws, {
      type: 'moderation:reported',
      reportId,
    });
  }
}
