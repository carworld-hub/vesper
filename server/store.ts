import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PersistedPrivateRoom {
  roomId: string;
  hostParticipantId: string;
  guestParticipantId: string | null;
  inviteTokenHash: string;
  locked: boolean;
  status: 'waiting' | 'active' | 'ended';
  blockedParticipantIds: string[];
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
}

export interface PersistedModerationReport {
  id: string;
  roomId: string;
  reporterParticipantId: string;
  reportedParticipantId: string | null;
  reason: string;
  details: string;
  createdAt: string;
}

export interface PersistedBlockEntry {
  blockerParticipantId: string;
  blockedParticipantId: string;
  createdAt: number;
}

interface PersistedStateSnapshot {
  version: 1;
  rooms: PersistedPrivateRoom[];
  reports: PersistedModerationReport[];
  blocks: PersistedBlockEntry[];
  updatedAt: number;
}

const STATE_FILE_NAME = 'vesper-state.json';

function resolveDefaultStateDir(): string {
  const configured = process.env.STATE_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  const cwdDir = path.resolve(process.cwd(), '.vesper-data');
  try {
    fs.mkdirSync(cwdDir, { recursive: true });
    fs.accessSync(cwdDir, fs.constants.W_OK);
    return cwdDir;
  } catch {
    return path.join(os.tmpdir(), 'vesper-data');
  }
}

const MAX_PERSISTED_ROOMS = 2000;
const MAX_PERSISTED_REPORTS = 1000;
const MAX_PERSISTED_BLOCKS = 5000;
const ENDED_ROOM_RETENTION_MS = 10 * 60 * 1000;

export class DurableRoomStore {
  private readonly stateDir: string;
  private readonly stateFile: string;
  private rooms = new Map<string, PersistedPrivateRoom>();
  private reports: PersistedModerationReport[] = [];
  private blocks: PersistedBlockEntry[] = [];
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(stateDir?: string) {
    this.stateDir = stateDir || resolveDefaultStateDir();
    this.stateFile = path.join(this.stateDir, STATE_FILE_NAME);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.stateFile)) {
        return;
      }
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw) as Partial<PersistedStateSnapshot>;
      if (parsed.version !== 1) return;

      const now = Date.now();
      if (Array.isArray(parsed.rooms)) {
        for (const room of parsed.rooms) {
          if (
            room &&
            typeof room.roomId === 'string' &&
            typeof room.hostParticipantId === 'string' &&
            typeof room.inviteTokenHash === 'string'
          ) {
            if (room.status === 'ended' && now - room.updatedAt > ENDED_ROOM_RETENTION_MS) {
              continue;
            }
            this.rooms.set(room.roomId, {
              ...room,
              blockedParticipantIds: Array.isArray(room.blockedParticipantIds)
                ? room.blockedParticipantIds
                : [],
            });
          }
        }
      }

      if (Array.isArray(parsed.reports)) {
        this.reports = parsed.reports.slice(-MAX_PERSISTED_REPORTS);
      }

      if (Array.isArray(parsed.blocks)) {
        this.blocks = parsed.blocks.slice(-MAX_PERSISTED_BLOCKS);
      }
    } catch (err) {
      console.error('Failed to reload durable room state, starting clean:', err);
    }
  }

  public scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNow();
    }, 150);
  }

  public flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      const snapshot: PersistedStateSnapshot = {
        version: 1,
        rooms: Array.from(this.rooms.values()).slice(-MAX_PERSISTED_ROOMS),
        reports: this.reports.slice(-MAX_PERSISTED_REPORTS),
        blocks: this.blocks.slice(-MAX_PERSISTED_BLOCKS),
        updatedAt: Date.now(),
      };
      const tmpFile = `${this.stateFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmpFile, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(tmpFile, this.stateFile);
    } catch (err) {
      console.error('Failed to persist room state:', err);
    }
  }

  public getRoom(roomId: string): PersistedPrivateRoom | undefined {
    return this.rooms.get(roomId);
  }

  public getAllRooms(): PersistedPrivateRoom[] {
    return Array.from(this.rooms.values());
  }

  public saveRoom(room: PersistedPrivateRoom, immediate = false): void {
    this.rooms.set(room.roomId, room);
    if (immediate) {
      this.flushNow();
    } else {
      this.scheduleFlush();
    }
  }

  public deleteRoom(roomId: string): void {
    if (this.rooms.delete(roomId)) {
      this.scheduleFlush();
    }
  }

  public addReport(report: PersistedModerationReport): void {
    this.reports.push(report);
    if (this.reports.length > MAX_PERSISTED_REPORTS) {
      this.reports.shift();
    }
    this.flushNow();
  }

  public addBlock(blockerParticipantId: string, blockedParticipantId: string): void {
    const exists = this.blocks.some(
      (b) =>
        b.blockerParticipantId === blockerParticipantId &&
        b.blockedParticipantId === blockedParticipantId
    );
    if (!exists) {
      this.blocks.push({
        blockerParticipantId,
        blockedParticipantId,
        createdAt: Date.now(),
      });
      if (this.blocks.length > MAX_PERSISTED_BLOCKS) {
        this.blocks.shift();
      }
      this.flushNow();
    }
  }

  public isBlockedBetween(a: string, b: string): boolean {
    return this.blocks.some(
      (entry) =>
        (entry.blockerParticipantId === a && entry.blockedParticipantId === b) ||
        (entry.blockerParticipantId === b && entry.blockedParticipantId === a)
    );
  }

  public pruneExpiredRooms(waitingTtlMs: number, activeIdleTtlMs: number): PersistedPrivateRoom[] {
    const now = Date.now();
    const expired: PersistedPrivateRoom[] = [];
    for (const [roomId, room] of this.rooms.entries()) {
      if (room.status === 'ended' && now - room.updatedAt > ENDED_ROOM_RETENTION_MS) {
        this.rooms.delete(roomId);
        continue;
      }
      if (room.status === 'waiting' && now - room.lastActivityAt > waitingTtlMs) {
        room.status = 'ended';
        room.updatedAt = now;
        expired.push(room);
        continue;
      }
      if (room.status === 'active' && now - room.lastActivityAt > activeIdleTtlMs) {
        room.status = 'ended';
        room.updatedAt = now;
        expired.push(room);
      }
    }
    if (expired.length > 0) {
      this.scheduleFlush();
    }
    return expired;
  }
}
