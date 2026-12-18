export type MediaErrorCode =
  | 'permission_denied'
  | 'not_found'
  | 'device_in_use'
  | 'overconstrained'
  | 'unsupported'
  | 'unknown';

export interface MediaErrorInfo {
  code: MediaErrorCode;
  title: string;
  message: string;
}

export interface AcquiredMediaResult {
  stream: MediaStream | null;
  hasVideo: boolean;
  hasAudio: boolean;
  error: MediaErrorInfo | null;
}

const DEFAULT_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  facingMode: 'user',
  width: { ideal: 1280 },
  height: { ideal: 720 },
};

const DEFAULT_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: { ideal: true },
  noiseSuppression: { ideal: true },
  autoGainControl: { ideal: true },
  channelCount: { ideal: 1 },
  sampleRate: { ideal: 48000 },
  sampleSize: { ideal: 16 },
};

function applySpeechTrackHints(stream: MediaStream | null): void {
  if (!stream) return;
  stream.getAudioTracks().forEach((track) => {
    try {
      if ('contentHint' in track) {
        track.contentHint = 'speech';
      }
    } catch {
      // ignore unsupported contentHint assignments
    }
  });
}

export function isMediaDevicesSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices) &&
    typeof navigator.mediaDevices.getUserMedia === 'function'
  );
}

export function mapMediaError(err: unknown): MediaErrorInfo {
  if (!isMediaDevicesSupported()) {
    return {
      code: 'unsupported',
      title: 'Camera & Mic Unavailable',
      message:
        'Your browser or current connection does not support camera and microphone access. Use HTTPS or a supported modern browser.',
    };
  }

  const name = err instanceof DOMException ? err.name : (err as Error)?.name || '';

  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return {
        code: 'permission_denied',
        title: 'Permission Denied',
        message:
          'Camera or microphone access was denied. Enable permissions in your browser site settings and retry.',
      };
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return {
        code: 'not_found',
        title: 'No Camera or Microphone Found',
        message:
          'No active camera or microphone device was detected. Connect a device and retry.',
      };
    case 'NotReadableError':
    case 'TrackStartError':
      return {
        code: 'device_in_use',
        title: 'Device In Use',
        message:
          'Your camera or microphone is currently being used by another application.',
      };
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return {
        code: 'overconstrained',
        title: 'Unsupported Device Settings',
        message:
          'The requested camera resolution is not supported by your hardware.',
      };
    default:
      return {
        code: 'unknown',
        title: 'Device Error',
        message: 'Unable to access your camera or microphone. Check your device and try again.',
      };
  }
}

export function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) return;
  stream.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // ignore track stop errors
    }
  });
}

export function stopVideoTracks(stream: MediaStream | null): void {
  if (!stream) return;
  stream.getVideoTracks().forEach((track) => {
    try {
      track.stop();
      stream.removeTrack(track);
    } catch {
      // ignore track cleanup errors
    }
  });
}

/**
 * Acquires local camera and microphone streams via navigator.mediaDevices.getUserMedia.
 * Falls back gracefully to audio-only or video-only if one device is missing.
 */
export async function acquireLocalMedia(): Promise<AcquiredMediaResult> {
  if (!isMediaDevicesSupported()) {
    return {
      stream: null,
      hasVideo: false,
      hasAudio: false,
      error: mapMediaError(null),
    };
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: DEFAULT_VIDEO_CONSTRAINTS,
      audio: DEFAULT_AUDIO_CONSTRAINTS,
    });
    applySpeechTrackHints(stream);
    return {
      stream,
      hasVideo: stream.getVideoTracks().length > 0,
      hasAudio: stream.getAudioTracks().length > 0,
      error: null,
    };
  } catch (primaryErr) {
    const mapped = mapMediaError(primaryErr);

    // If permission was explicitly denied or device is blocked, do not prompt repeatedly
    if (mapped.code === 'permission_denied' || mapped.code === 'device_in_use') {
      return {
        stream: null,
        hasVideo: false,
        hasAudio: false,
        error: mapped,
      };
    }

    // Attempt audio-only fallback (e.g. desktop without a webcam)
    try {
      const audioStream = await navigator.mediaDevices.getUserMedia({
        audio: DEFAULT_AUDIO_CONSTRAINTS,
        video: false,
      });
      applySpeechTrackHints(audioStream);
      const fallbackError: MediaErrorInfo =
        mapped.code === 'not_found'
          ? {
              code: 'not_found',
              title: 'Camera Unavailable',
              message: 'No camera detected. Your microphone is active.',
            }
          : mapped;
      return {
        stream: audioStream,
        hasVideo: false,
        hasAudio: audioStream.getAudioTracks().length > 0,
        error: fallbackError,
      };
    } catch {
      // Attempt video-only fallback (e.g. camera without mic)
      try {
        const videoStream = await navigator.mediaDevices.getUserMedia({
          video: DEFAULT_VIDEO_CONSTRAINTS,
          audio: false,
        });
        return {
          stream: videoStream,
          hasVideo: videoStream.getVideoTracks().length > 0,
          hasAudio: false,
          error: null,
        };
      } catch {
        return {
          stream: null,
          hasVideo: false,
          hasAudio: false,
          error: mapped,
        };
      }
    }
  }
}

export async function acquireVideoTrackOnly(): Promise<{
  track: MediaStreamTrack | null;
  error: MediaErrorInfo | null;
}> {
  if (!isMediaDevicesSupported()) {
    return { track: null, error: mapMediaError(null) };
  }
  try {
    const tempStream = await navigator.mediaDevices.getUserMedia({
      video: DEFAULT_VIDEO_CONSTRAINTS,
      audio: false,
    });
    const track = tempStream.getVideoTracks()[0] || null;
    return { track, error: null };
  } catch (err) {
    return { track: null, error: mapMediaError(err) };
  }
}

export async function acquireAudioTrackOnly(): Promise<{
  track: MediaStreamTrack | null;
  error: MediaErrorInfo | null;
}> {
  if (!isMediaDevicesSupported()) {
    return { track: null, error: mapMediaError(null) };
  }
  try {
    const tempStream = await navigator.mediaDevices.getUserMedia({
      audio: DEFAULT_AUDIO_CONSTRAINTS,
      video: false,
    });
    applySpeechTrackHints(tempStream);
    const track = tempStream.getAudioTracks()[0] || null;
    return { track, error: null };
  } catch (err) {
    return { track: null, error: mapMediaError(err) };
  }
}
