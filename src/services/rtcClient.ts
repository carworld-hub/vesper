export interface RtcConfigResponse {
  iceServers: RTCIceServer[];
  hasTurn?: boolean;
  ttlSeconds?: number;
  scoped?: boolean;
}

export async function fetchIceServers(
  sessionToken: string | null
): Promise<RTCIceServer[]> {
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (sessionToken) {
      headers.Authorization = `Bearer ${sessionToken}`;
    }

    const res = await fetch('/api/rtc-config', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as RtcConfigResponse;
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      return data.iceServers;
    }
  } catch {
    // Fallback to public Google STUN if config endpoint is temporarily unreachable
  }
  return [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
}

export function buildWebSocketUrl(sessionToken: string | null): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (sessionToken) {
    return `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(sessionToken)}`;
  }
  return `${protocol}//${window.location.host}/ws`;
}
