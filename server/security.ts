import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const FALLBACK_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

function getSigningSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  return configured && configured.length >= 16 ? configured : FALLBACK_SESSION_SECRET;
}

export interface SignedParticipantTokenPayload {
  pid: string;
  iat: number;
  exp: number;
}

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const PARTICIPANT_ID_REGEX = /^p_[a-zA-Z0-9_-]{8,64}$/;
const ROOM_ID_REGEX = /^room_[a-zA-Z0-9_-]{6,64}$/;
const INVITE_TOKEN_REGEX = /^[a-zA-Z0-9_-]{16,128}$/;

export function isValidParticipantId(id: unknown): id is string {
  return typeof id === 'string' && PARTICIPANT_ID_REGEX.test(id);
}

export function isValidRoomId(id: unknown): id is string {
  return typeof id === 'string' && ROOM_ID_REGEX.test(id);
}

export function isValidInviteToken(token: unknown): token is string {
  return typeof token === 'string' && INVITE_TOKEN_REGEX.test(token);
}

export function generateParticipantId(): string {
  return `p_${crypto.randomBytes(12).toString('base64url')}`;
}

export function generateRoomId(): string {
  return `room_${crypto.randomBytes(8).toString('base64url')}`;
}

export function generateInviteToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function hashSecret(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export function signParticipantToken(participantId: string): string {
  const now = Date.now();
  const payload: SignedParticipantTokenPayload = {
    pid: participantId,
    iat: now,
    exp: now + TOKEN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyParticipantToken(token: unknown): string | null {
  if (typeof token !== 'string' || !token.includes('.') || token.length > 512) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as Partial<SignedParticipantTokenPayload>;

    if (
      !isValidParticipantId(parsed.pid) ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < Date.now()
    ) {
      return null;
    }
    return parsed.pid;
  } catch {
    return null;
  }
}

export interface ClientIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/**
 * Builds ICE servers without ever exposing permanent TURN shared secrets.
 * - Always includes public Google STUN fallback.
 * - If TURN_SHARED_SECRET is set, mints short-lived HMAC-SHA1 TURN REST credentials scoped to participantId.
 * - Static TURN_USERNAME / TURN_CREDENTIAL are only included for verified active room participants.
 */
const DEFAULT_GOOGLE_STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

export function buildScopedIceServers(participantId: string | null): {
  iceServers: ClientIceServer[];
  hasTurn: boolean;
  ttlSeconds: number;
} {
  const rawStun = process.env.STUN_URLS?.trim();
  const parsedStun = rawStun
    ? rawStun
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^stuns?:[^\s]+$/i.test(s))
    : [];
  const stunUrls = parsedStun.length > 0 ? parsedStun : DEFAULT_GOOGLE_STUN;

  const iceServers: ClientIceServer[] = [{ urls: stunUrls }];
  let hasTurn = false;
  const ttlRaw = Number(process.env.TURN_TTL_SECONDS || '600');
  const ttlSeconds = Number.isFinite(ttlRaw) && ttlRaw >= 60 && ttlRaw <= 3600 ? Math.floor(ttlRaw) : 600;

  if (!participantId) {
    return { iceServers, hasTurn, ttlSeconds };
  }

  const rawTurn = process.env.TURN_URLS?.trim();
  const turnUrls = rawTurn
    ? rawTurn
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^turns?:[^\s]+$/i.test(s))
    : [];

  if (turnUrls.length === 0) {
    return { iceServers, hasTurn, ttlSeconds };
  }

  const sharedSecret = process.env.TURN_SHARED_SECRET?.trim();
  if (sharedSecret) {
    const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
    const ephemeralUsername = `${expiry}:${participantId}`;
    const ephemeralCredential = crypto
      .createHmac('sha1', sharedSecret)
      .update(ephemeralUsername)
      .digest('base64');

    iceServers.push({
      urls: turnUrls,
      username: ephemeralUsername,
      credential: ephemeralCredential,
    });
    hasTurn = true;
    return { iceServers, hasTurn, ttlSeconds };
  }

  const staticUsername = process.env.TURN_USERNAME?.trim();
  const staticCredential = process.env.TURN_CREDENTIAL?.trim();
  if (staticUsername && staticCredential) {
    iceServers.push({
      urls: turnUrls,
      username: staticUsername,
      credential: staticCredential,
    });
    hasTurn = true;
  }

  return { iceServers, hasTurn, ttlSeconds };
}

export function isAllowedWebSocketOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    // Non-browser / CLI / same-origin upgrade without Origin header
    return true;
  }

  let originHost = '';
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }

  const forwardedHost = req.headers['x-forwarded-host'];
  const hostHeader = Array.isArray(forwardedHost)
    ? forwardedHost[0]
    : forwardedHost || req.headers.host || '';
  const normalizedHost = hostHeader.split(',')[0].trim().toLowerCase();

  if (normalizedHost && originHost === normalizedHost) {
    return true;
  }

  const configuredAppUrl = process.env.APP_URL?.trim();
  if (configuredAppUrl) {
    try {
      if (new URL(configuredAppUrl).host.toLowerCase() === originHost) {
        return true;
      }
    } catch {
      // ignore malformed APP_URL
    }
  }

  const allowedOrigins = process.env.ALLOWED_ORIGINS?.trim();
  if (allowedOrigins) {
    const normalizedOrigin = origin.replace(/\/+$/, '').toLowerCase();
    const list = allowedOrigins
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
      .filter(Boolean);

    for (const entry of list) {
      if (entry === normalizedOrigin || entry === originHost) {
        return true;
      }
      try {
        const parsed = new URL(entry);
        if (parsed.origin.toLowerCase() === normalizedOrigin || parsed.host.toLowerCase() === originHost) {
          return true;
        }
      } catch {
        // entry was a bare hostname, already checked above
      }
    }
  }

  return false;
}

export class SlidingWindowLimiter {
  private buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxHits: number;

  constructor(windowMs: number, maxHits: number) {
    this.windowMs = windowMs;
    this.maxHits = maxHits;
  }

  public allow(key: string): boolean {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const prev = this.buckets.get(key) || [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= this.maxHits) {
      this.buckets.set(key, recent);
      return false;
    }
    recent.push(now);
    this.buckets.set(key, recent);

    if (this.buckets.size > 5000) {
      for (const [k, list] of this.buckets.entries()) {
        if (list.length === 0 || list[list.length - 1] <= cutoff) {
          this.buckets.delete(k);
        }
      }
    }
    return true;
  }
}
