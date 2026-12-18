import { useCallback, useEffect, useRef, useState } from 'react';
import {
  acquireAudioTrackOnly,
  acquireLocalMedia,
  acquireVideoTrackOnly,
  isMediaDevicesSupported,
  MediaErrorInfo,
  stopMediaStream,
  stopVideoTracks,
} from '../services/mediaService';

export type MediaStatus = 'idle' | 'requesting' | 'ready' | 'error';

interface UseLocalMediaOptions {
  autoStart?: boolean;
  onAudioDisconnected?: () => void;
  onAudioDeviceAvailable?: () => void;
}

export function useLocalMedia(optionsOrAutoStart: boolean | UseLocalMediaOptions = true) {
  const options: UseLocalMediaOptions =
    typeof optionsOrAutoStart === 'boolean'
      ? { autoStart: optionsOrAutoStart }
      : optionsOrAutoStart;

  const autoStart = options.autoStart ?? true;
  const onAudioDisconnectedRef = useRef(options.onAudioDisconnected);
  const onAudioDeviceAvailableRef = useRef(options.onAudioDeviceAvailable);
  onAudioDisconnectedRef.current = options.onAudioDisconnected;
  onAudioDeviceAvailableRef.current = options.onAudioDeviceAvailable;

  const streamRef = useRef<MediaStream | null>(null);
  const mountedRef = useRef(true);
  const audioDisconnectedRef = useRef(false);

  const [stream, setStream] = useState<MediaStream | null>(null);
  const [status, setStatus] = useState<MediaStatus>('idle');
  const [cameraEnabled, setCameraEnabled] = useState<boolean>(false);
  const [micEnabled, setMicEnabled] = useState<boolean>(false);
  const [audioLost, setAudioLost] = useState<boolean>(false);
  const [error, setError] = useState<MediaErrorInfo | null>(null);

  const attachTrackListeners = useCallback((mediaStream: MediaStream | null) => {
    if (!mediaStream) return;

    mediaStream.getVideoTracks().forEach((track) => {
      track.onended = () => {
        if (!mountedRef.current || streamRef.current !== mediaStream) return;
        mediaStream.removeTrack(track);
        const remaining = new MediaStream(mediaStream.getTracks());
        streamRef.current = remaining;
        setStream(remaining);
        setCameraEnabled(remaining.getVideoTracks().some((t) => t.readyState === 'live'));
      };
    });

    mediaStream.getAudioTracks().forEach((track) => {
      track.onended = () => {
        if (!mountedRef.current || streamRef.current !== mediaStream) return;
        mediaStream.removeTrack(track);
        const remaining = new MediaStream(mediaStream.getTracks());
        streamRef.current = remaining;
        setStream(remaining);
        const stillHasLiveMic = remaining
          .getAudioTracks()
          .some((t) => t.readyState === 'live' && t.enabled);
        setMicEnabled(stillHasLiveMic);
        if (!stillHasLiveMic) {
          audioDisconnectedRef.current = true;
          setAudioLost(true);
          onAudioDisconnectedRef.current?.();
        }
      };
    });
  }, []);

  const stopAllMedia = useCallback(() => {
    const current = streamRef.current;
    if (current) {
      current.getTracks().forEach((t) => {
        t.onended = null;
      });
    }
    stopMediaStream(current);
    streamRef.current = null;
    audioDisconnectedRef.current = false;
    if (mountedRef.current) {
      setStream(null);
      setCameraEnabled(false);
      setMicEnabled(false);
      setAudioLost(false);
    }
  }, []);

  const startMedia = useCallback(async () => {
    setStatus('requesting');
    setError(null);
    audioDisconnectedRef.current = false;
    setAudioLost(false);

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => {
        t.onended = null;
      });
      stopMediaStream(streamRef.current);
      streamRef.current = null;
    }

    const result = await acquireLocalMedia();

    if (!mountedRef.current) {
      stopMediaStream(result.stream);
      return;
    }

    attachTrackListeners(result.stream);
    streamRef.current = result.stream;
    setStream(result.stream);
    setCameraEnabled(result.hasVideo);
    setMicEnabled(result.hasAudio);
    setError(result.error);
    setStatus(result.stream ? 'ready' : 'error');
  }, [attachTrackListeners]);

  const retryCamera = useCallback(async () => {
    const currentStream = streamRef.current;
    const hasLiveAudio = Boolean(
      currentStream && currentStream.getAudioTracks().some((t) => t.readyState === 'live')
    );

    if (!currentStream || !hasLiveAudio) {
      await startMedia();
      return;
    }

    setError(null);
    const { track, error: videoErr } = await acquireVideoTrackOnly();

    if (!mountedRef.current) {
      track?.stop();
      return;
    }

    if (videoErr || !track) {
      setError(videoErr);
      setCameraEnabled(false);
      return;
    }

    // Preserve existing live audio tracks without touching or restarting the microphone
    stopVideoTracks(currentStream);
    const nextStream = new MediaStream([...currentStream.getAudioTracks(), track]);
    attachTrackListeners(nextStream);
    streamRef.current = nextStream;
    setStream(nextStream);
    setCameraEnabled(true);
    setStatus('ready');
  }, [attachTrackListeners, startMedia]);

  useEffect(() => {
    mountedRef.current = true;
    if (autoStart) {
      void startMedia();
    }
    return () => {
      mountedRef.current = false;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => {
          t.onended = null;
        });
        stopMediaStream(streamRef.current);
        streamRef.current = null;
      }
    };
  }, [autoStart, startMedia]);

  // Monitor physical microphone connection changes so unplugged/reconnected headsets surface recovery
  useEffect(() => {
    if (!isMediaDevicesSupported() || typeof navigator.mediaDevices.addEventListener !== 'function') {
      return;
    }

    const handleDeviceChange = async () => {
      if (!mountedRef.current || !audioDisconnectedRef.current) return;
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const hasAudioInput = devices.some((d) => d.kind === 'audioinput');
        if (hasAudioInput && audioDisconnectedRef.current && mountedRef.current) {
          onAudioDeviceAvailableRef.current?.();
        }
      } catch {
        // Ignore enumerateDevices errors on restricted browsers
      }
    };

    const listener = () => {
      void handleDeviceChange();
    };
    navigator.mediaDevices.addEventListener('devicechange', listener);
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', listener);
    };
  }, []);

  const toggleCamera = useCallback(async () => {
    const currentStream = streamRef.current;

    if (cameraEnabled) {
      if (currentStream) {
        currentStream.getVideoTracks().forEach((t) => {
          t.onended = null;
        });
      }
      stopVideoTracks(currentStream);
      setCameraEnabled(false);
      if (currentStream) {
        const nextStream = new MediaStream(currentStream.getTracks());
        attachTrackListeners(nextStream);
        streamRef.current = nextStream;
        setStream(nextStream);
      }
      return;
    }

    await retryCamera();
  }, [attachTrackListeners, cameraEnabled, retryCamera]);

  const toggleMic = useCallback(async () => {
    const currentStream = streamRef.current;
    const audioTracks = currentStream
      ? currentStream.getAudioTracks().filter((t) => t.readyState === 'live')
      : [];

    if (audioTracks.length > 0) {
      const nextEnabled = !micEnabled;
      audioTracks.forEach((track) => {
        track.enabled = nextEnabled;
      });
      audioDisconnectedRef.current = false;
      setAudioLost(false);
      setMicEnabled(nextEnabled);
      return;
    }

    setError(null);
    const { track, error: audioErr } = await acquireAudioTrackOnly();

    if (!mountedRef.current) {
      track?.stop();
      return;
    }

    if (audioErr || !track) {
      setError(audioErr);
      setMicEnabled(false);
      return;
    }

    audioDisconnectedRef.current = false;
    setAudioLost(false);

    const nextStream = currentStream
      ? new MediaStream([...currentStream.getVideoTracks(), track])
      : new MediaStream([track]);

    attachTrackListeners(nextStream);
    streamRef.current = nextStream;
    setStream(nextStream);
    setMicEnabled(true);
    setStatus('ready');
  }, [attachTrackListeners, micEnabled]);

  return {
    stream,
    status,
    cameraEnabled,
    micEnabled,
    audioLost,
    error,
    startMedia,
    retryCamera,
    stopAllMedia,
    toggleCamera,
    toggleMic,
  };
}
