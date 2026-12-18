import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Flag,
  Mic,
  MicOff,
  PhoneOff,
  RefreshCw,
  Send,
  SkipForward,
  User,
  Video,
  VideoOff,
  Volume2,
  X,
} from 'lucide-react';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import { useApp } from '../context/AppContext';
import { useLocalMedia } from '../hooks/useLocalMedia';

const REPORT_REASONS = [
  'Harassment or abusive language',
  'Inappropriate or explicit behavior',
  'Spam, scam, or solicitation',
  'Underage safety concern',
];

export function VideoRoomPage() {
  const {
    onlineCount,
    wsConnected,
    matchStatus,
    connectionError,
    activeRoomId,
    peerRole,
    remoteStream,
    remoteHasVideo,
    messages,
    syncLocalStream,
    sendChatMessage,
    reportPeer,
    skipMatch,
    retryConnection,
    leaveRoom,
    showToast,
  } = useApp();

  const {
    stream,
    status,
    cameraEnabled,
    micEnabled,
    audioLost,
    error: mediaError,
    retryCamera,
    stopAllMedia,
    toggleCamera,
    toggleMic,
  } = useLocalMedia({
    autoStart: true,
    onAudioDisconnected: () => {
      showToast('Microphone disconnected — reconnect or click Mic');
    },
    onAudioDeviceAvailable: () => {
      showToast('Microphone detected — click Mic to re-enable');
    },
  });

  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [reportReason, setReportReason] = useState(REPORT_REASONS[0]);
  const [reportDetails, setReportDetails] = useState('');
  const [chatDraft, setChatDraft] = useState('');
  const [audioBlocked, setAudioBlocked] = useState(false);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const remoteAudioStreamRef = useRef<MediaStream | null>(null);
  const remoteAudioTrackIdRef = useRef<string | null>(null);
  const remoteVideoTrackIdRef = useRef<string | null>(null);

  const hasLiveLocalVideo = Boolean(
    cameraEnabled && stream && stream.getVideoTracks().length > 0
  );

  const showRemoteVideo = Boolean(
    remoteStream && remoteHasVideo && matchStatus === 'connected'
  );

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  useEffect(() => {
    syncLocalStream(stream);
  }, [stream, syncLocalStream]);

  useEffect(() => {
    const videoEl = localVideoRef.current;
    if (!videoEl) return;

    if (cameraEnabled && stream && stream.getVideoTracks().length > 0) {
      videoEl.srcObject = stream;
      void videoEl.play().catch(() => {});
    } else {
      videoEl.srcObject = null;
    }
  }, [stream, cameraEnabled]);

  useEffect(() => {
    const videoEl = remoteVideoRef.current;
    if (!videoEl) return;

    const peerTag =
      peerRole === 'caller' ? 'Peer A (caller)' : peerRole === 'callee' ? 'Peer B (callee)' : 'Peer (unassigned)';

    const liveVideoTrack =
      remoteStream?.getVideoTracks().find((t) => t.readyState === 'live') ?? null;
    const nextVideoTrackId = liveVideoTrack?.id ?? null;

    if (!liveVideoTrack || !nextVideoTrackId) {
      if (remoteVideoTrackIdRef.current !== null) {
        remoteVideoTrackIdRef.current = null;
        videoEl.srcObject = null;
      }
      return;
    }

    // Attach live video track immediately (even while muted) on a full-size video sink
    // so Safari/WebKit decodes the incoming frames and fires unmute reliably.
    if (remoteVideoTrackIdRef.current !== nextVideoTrackId) {
      remoteVideoTrackIdRef.current = nextVideoTrackId;
      videoEl.srcObject = new MediaStream([liveVideoTrack]);
      console.info(`[Vesper Media][${peerTag}] attach remote <video>`, {
        trackId: liveVideoTrack.id,
        kind: liveVideoTrack.kind,
        enabled: liveVideoTrack.enabled,
        muted: liveVideoTrack.muted,
        readyState: liveVideoTrack.readyState,
        showRemoteVideo,
      });
      void videoEl
        .play()
        .then(() => {
          console.info(`[Vesper Media][${peerTag}] remote <video>.play() succeeded`, {
            trackId: nextVideoTrackId,
          });
        })
        .catch((err) => {
          console.warn(`[Vesper Media][${peerTag}] remote <video>.play() rejected`, {
            trackId: nextVideoTrackId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    } else if (showRemoteVideo && videoEl.paused) {
      void videoEl.play().catch(() => {});
    }
  }, [peerRole, remoteStream, showRemoteVideo]);

  useEffect(() => {
    const audioEl = remoteAudioRef.current;
    if (!audioEl) return;

    const peerTag =
      peerRole === 'caller' ? 'Peer A (caller)' : peerRole === 'callee' ? 'Peer B (callee)' : 'Peer (unassigned)';

    const liveAudioTrack =
      remoteStream?.getAudioTracks().find((t) => t.readyState === 'live') ?? null;
    const nextAudioTrackId = liveAudioTrack?.id ?? null;

    if (!liveAudioTrack || !nextAudioTrackId) {
      if (remoteAudioTrackIdRef.current !== null) {
        remoteAudioTrackIdRef.current = null;
        remoteAudioStreamRef.current = null;
        audioEl.srcObject = null;
        setAudioBlocked(false);
      }
      return;
    }

    // Only initialize the <audio> sink when the live audio track itself changes,
    // preventing audio cutoffs or false autoplay blocks when the video track arrives second.
    if (remoteAudioTrackIdRef.current === nextAudioTrackId) {
      return;
    }

    remoteAudioTrackIdRef.current = nextAudioTrackId;
    const audioOnlyStream = new MediaStream([liveAudioTrack]);
    remoteAudioStreamRef.current = audioOnlyStream;
    audioEl.srcObject = audioOnlyStream;
    audioEl.muted = false;
    audioEl.volume = 1.0;

    console.info(`[Vesper Media][${peerTag}] attach remote <audio>`, {
      trackId: liveAudioTrack.id,
      kind: liveAudioTrack.kind,
      enabled: liveAudioTrack.enabled,
      muted: liveAudioTrack.muted,
      readyState: liveAudioTrack.readyState,
    });

    void audioEl
      .play()
      .then(() => {
        console.info(`[Vesper Media][${peerTag}] remote <audio>.play() succeeded`, {
          trackId: nextAudioTrackId,
        });
        if (remoteAudioTrackIdRef.current === nextAudioTrackId) {
          setAudioBlocked(false);
        }
      })
      .catch((err) => {
        console.warn(`[Vesper Media][${peerTag}] remote <audio>.play() blocked`, {
          trackId: nextAudioTrackId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (remoteAudioTrackIdRef.current === nextAudioTrackId) {
          setAudioBlocked(true);
        }
      });
  }, [peerRole, remoteStream]);

  useEffect(() => {
    if (!audioBlocked) return;
    const resumeAudio = () => {
      const audioEl = remoteAudioRef.current;
      if (!audioEl || !remoteAudioStreamRef.current) return;
      void audioEl
        .play()
        .then(() => setAudioBlocked(false))
        .catch(() => {});
    };
    window.addEventListener('pointerdown', resumeAudio);
    window.addEventListener('keydown', resumeAudio);
    return () => {
      window.removeEventListener('pointerdown', resumeAudio);
      window.removeEventListener('keydown', resumeAudio);
    };
  }, [audioBlocked]);

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatDraft.trim() || matchStatus !== 'connected') return;
    sendChatMessage(chatDraft);
    setChatDraft('');
  };

  const handleReportSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    reportPeer(reportReason, reportDetails);
    setReportDetails('');
    setReportModalOpen(false);
  };

  const handleSkip = () => {
    setChatDraft('');
    remoteVideoTrackIdRef.current = null;
    remoteAudioTrackIdRef.current = null;
    remoteAudioStreamRef.current = null;
    setAudioBlocked(false);
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }
    skipMatch();
  };

  const handleLeaveRoom = () => {
    remoteVideoTrackIdRef.current = null;
    remoteAudioTrackIdRef.current = null;
    remoteAudioStreamRef.current = null;
    setAudioBlocked(false);
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }
    stopAllMedia();
    leaveRoom();
  };

  const remoteStatusText = !wsConnected && matchStatus === 'reconnecting'
    ? 'Reconnecting signaling...'
    : matchStatus === 'waiting'
      ? 'Waiting for participant...'
      : matchStatus === 'negotiating'
        ? 'Connecting to participant...'
        : matchStatus === 'connecting'
          ? 'Establishing secure connection...'
          : matchStatus === 'reconnecting'
            ? 'Reconnecting media...'
            : matchStatus === 'failed'
              ? connectionError || 'Connection failed'
              : matchStatus === 'connected'
                ? 'Camera off'
                : 'Searching for participant...';

  const canChat = matchStatus === 'connected';

  return (
    <div className="min-h-screen md:h-screen bg-slate-50 text-slate-900 dark:bg-[#050507] dark:text-[#F4F4F6] flex flex-col transition-colors duration-150">
      {/* Minimal Top Bar */}
      <header className="shrink-0 border-b border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#08080C] px-4 py-3 sm:px-6 flex items-center justify-between gap-4">
        <span className="font-display text-xl font-bold tracking-tight text-slate-900 dark:text-white">
          Vesper
        </span>

        <div className="flex items-center gap-4 shrink-0">
          <span className="text-xs sm:text-sm font-medium text-slate-600 dark:text-[#A1A1AA] tabular-nums whitespace-nowrap">
            <span className="font-semibold text-slate-900 dark:text-white">
              {onlineCount}
            </span>{' '}
            online
          </span>
          <ThemeToggle compact />
        </div>
      </header>

      {/* Main Workspace: Square Video Boxes (Left) + Chat Panel (Right) */}
      <main className="flex-1 min-h-0 mx-auto w-full max-w-[1440px] p-3 sm:p-4 lg:p-5 flex flex-col gap-3.5">
        <div className="flex-1 min-h-0 flex flex-col md:flex-row gap-3.5 sm:gap-4">
          {/* Left Column: Two Square Video Boxes */}
          <section
            aria-label="Video feeds"
            className="grid grid-cols-2 md:flex md:flex-col md:w-[250px] lg:w-[300px] xl:w-[340px] shrink-0 gap-2.5 sm:gap-3.5 md:justify-center"
          >
            {/* Upper-Left: Remote Participant Square Box */}
            <div className="relative aspect-square w-full overflow-hidden rounded-2xl border border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#0B0B10] flex flex-col items-center justify-center text-center">
              <audio
                ref={remoteAudioRef}
                autoPlay
                playsInline
                aria-hidden="true"
                className="hidden"
              />
              <video
                ref={remoteVideoRef}
                autoPlay
                playsInline
                muted
                aria-label="Remote participant video"
                className={
                  showRemoteVideo
                    ? 'h-full w-full object-cover'
                    : 'pointer-events-none absolute inset-0 h-full w-full object-cover opacity-0'
                }
              />

              {audioBlocked && matchStatus === 'connected' && (
                <button
                  type="button"
                  onClick={() => {
                    const el = remoteAudioRef.current;
                    if (el) {
                      void el.play().then(() => setAudioBlocked(false)).catch(() => {});
                    }
                  }}
                  className="absolute bottom-2.5 left-2.5 z-10 inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-500/40 bg-amber-50/95 dark:bg-amber-950/85 px-2.5 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-200 backdrop-blur-sm"
                >
                  <Volume2 className="h-3.5 w-3.5" />
                  <span>Tap to hear audio</span>
                </button>
              )}

              {!showRemoteVideo && (
                <div className="p-4 flex flex-col items-center justify-center">
                  {matchStatus === 'failed' ? (
                    <div className="flex h-11 w-11 items-center justify-center rounded-full border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-amber-600 dark:text-amber-300">
                      <AlertCircle className="h-5 w-5" />
                    </div>
                  ) : (
                    <div className="flex h-12 w-12 sm:h-14 sm:w-14 items-center justify-center rounded-full border border-slate-200 dark:border-white/[0.08] bg-slate-100 dark:bg-[#13131B] text-slate-400 dark:text-[#71717A]">
                      <User className="h-5 w-5 sm:h-6 sm:w-6" />
                    </div>
                  )}

                  <p className="mt-2.5 text-[11px] sm:text-xs leading-snug text-slate-500 dark:text-[#A1A1AA] line-clamp-3">
                    {remoteStatusText}
                  </p>

                  {matchStatus === 'failed' && (
                    <button
                      type="button"
                      onClick={retryConnection}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-white/12 bg-slate-50 dark:bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:text-[#E4E4E7] hover:bg-slate-100 dark:hover:bg-white/[0.08] transition-colors"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>Retry</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Lower-Left: User's Live Camera Square Box */}
            <div className="relative aspect-square w-full overflow-hidden rounded-2xl border border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#0B0B10] flex flex-col items-center justify-center">
              {hasLiveLocalVideo ? (
                <video
                  ref={localVideoRef}
                  autoPlay
                  playsInline
                  muted
                  aria-label="Your live camera preview"
                  className="h-full w-full object-cover scale-x-[-1]"
                />
              ) : status === 'requesting' ? (
                <div className="p-4 text-center">
                  <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-[#8B5CF6]/30 bg-[#8B5CF6]/10 text-[#7C3AED] dark:text-[#A78BFA]">
                    <Video className="h-5 w-5" />
                  </div>
                  <p className="mt-2.5 text-[11px] sm:text-xs font-medium text-slate-700 dark:text-[#D4D4D8]">
                    Requesting camera & mic...
                  </p>
                </div>
              ) : mediaError ? (
                <div className="p-4 text-center">
                  <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-amber-600 dark:text-amber-300">
                    <AlertCircle className="h-4 w-4" />
                  </div>
                  <p className="mt-2 text-xs font-medium text-slate-900 dark:text-white">
                    {mediaError.title}
                  </p>
                  <p className="mt-1 text-[11px] leading-snug text-slate-500 dark:text-[#A1A1AA] line-clamp-3">
                    {mediaError.message}
                  </p>
                  <button
                    type="button"
                    onClick={() => void retryCamera()}
                    className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-white/12 bg-slate-50 dark:bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-[#E4E4E7] hover:bg-slate-100 dark:hover:bg-white/[0.08] transition-colors"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>Retry</span>
                  </button>
                </div>
              ) : (
                <div className="p-4 text-center">
                  <div className="mx-auto flex h-12 w-12 sm:h-14 sm:w-14 items-center justify-center rounded-full border border-slate-200 dark:border-white/[0.08] bg-slate-100 dark:bg-[#13131B] text-slate-400 dark:text-[#71717A]">
                    <VideoOff className="h-5 w-5 sm:h-6 sm:w-6" />
                  </div>
                  <p className="mt-2.5 text-[11px] sm:text-xs text-slate-500 dark:text-[#71717A]">
                    Camera off
                  </p>
                </div>
              )}

              {/* Subtle Microphone State in Corner */}
              <div
                className={`absolute bottom-2.5 right-2.5 inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium border backdrop-blur-sm ${
                  micEnabled
                    ? 'border-slate-200/80 dark:border-white/15 bg-white/85 dark:bg-black/60 text-slate-800 dark:text-[#E4E4E7]'
                    : 'border-rose-300 dark:border-rose-500/40 bg-rose-50/95 dark:bg-rose-950/80 text-rose-700 dark:text-rose-200'
                }`}
              >
                {micEnabled ? (
                  <>
                    <Mic className="h-3 w-3 text-[#7C3AED] dark:text-[#A78BFA]" />
                    <span className="hidden sm:inline">Mic on</span>
                  </>
                ) : (
                  <>
                    <MicOff className="h-3 w-3" />
                    <span>{audioLost ? 'Mic lost' : 'Muted'}</span>
                  </>
                )}
              </div>
            </div>
          </section>

          {/* Right Column: Text Chat Panel */}
          <section
            aria-label="Text chat"
            className="flex-1 min-w-0 min-h-[340px] md:min-h-0 flex flex-col rounded-2xl border border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#0B0B10] overflow-hidden"
          >
            {/* Chat Message Feed */}
            <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-3">
              {messages.length === 0 ? (
                <div className="h-full min-h-[180px] flex items-center justify-center text-center">
                  <p className="text-xs sm:text-sm text-slate-400 dark:text-[#71717A]">
                    {canChat
                      ? 'Connected. Say hello!'
                      : matchStatus === 'failed'
                        ? connectionError || 'Connection closed.'
                        : matchStatus === 'waiting'
                          ? 'Waiting for a participant to join...'
                          : 'Waiting for connection...'}
                  </p>
                </div>
              ) : (
                messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${
                      msg.sender === 'you' ? 'items-end' : 'items-start'
                    }`}
                  >
                    <div className="flex items-center gap-2 text-[11px] text-slate-400 dark:text-[#71717A] mb-1">
                      <span className="font-medium text-slate-600 dark:text-[#A1A1AA]">
                        {msg.sender === 'you' ? 'You' : 'Participant'}
                      </span>
                      <span className="font-mono tabular-nums">{msg.timestamp}</span>
                    </div>
                    <div
                      className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
                        msg.sender === 'you'
                          ? 'bg-[#7C3AED] text-white'
                          : 'border border-slate-200 dark:border-white/[0.08] bg-slate-100 dark:bg-[#14141D] text-slate-900 dark:text-[#E4E4E7]'
                      }`}
                    >
                      {msg.body}
                    </div>
                  </div>
                ))
              )}
              <div ref={chatEndRef} />
            </div>

            {/* Chat Input & Send */}
            <form
              onSubmit={handleSendChat}
              className="shrink-0 border-t border-slate-200 dark:border-white/[0.08] bg-slate-50/70 dark:bg-[#08080C] p-3 sm:p-4 flex items-center gap-2.5"
            >
              <input
                type="text"
                value={chatDraft}
                onChange={(e) => setChatDraft(e.target.value)}
                disabled={!canChat}
                placeholder={canChat ? 'Type a message...' : 'Waiting for connection...'}
                aria-label="Message input"
                className="flex-1 min-w-0 rounded-xl border border-slate-200 dark:border-white/10 bg-white dark:bg-[#050507] px-3.5 py-2.5 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-[#52525B] focus:border-[#8B5CF6] focus:outline-none disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={!chatDraft.trim() || !canChat}
                aria-label="Send message"
                className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-[#7C3AED] px-4 sm:px-5 text-sm font-medium text-white hover:bg-[#6D28D9] transition-colors disabled:opacity-40 shrink-0"
              >
                <Send className="h-4 w-4" />
                <span>Send</span>
              </button>
            </form>
          </section>
        </div>

        {/* Clean Single-Row Bottom Control Bar */}
        <footer className="shrink-0 rounded-2xl border border-slate-200 dark:border-white/[0.08] bg-white dark:bg-[#0B0B10] px-3 py-2.5 sm:px-5 sm:py-3 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {/* Skip Button */}
            <button
              type="button"
              onClick={handleSkip}
              disabled={matchStatus === 'waiting' || matchStatus === 'idle'}
              aria-label="Skip participant"
              className="inline-flex h-11 min-w-[44px] items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-4 text-xs sm:text-sm font-semibold text-white hover:bg-[#6D28D9] transition-colors disabled:opacity-45"
            >
              <SkipForward className="h-4 w-4" />
              <span>Skip</span>
            </button>

            {/* Leave Room Button */}
            <button
              type="button"
              onClick={handleLeaveRoom}
              aria-label="Leave room"
              className="inline-flex h-11 min-w-[44px] items-center justify-center gap-2 rounded-xl bg-[#DC2626] px-4 text-xs sm:text-sm font-semibold text-white hover:bg-[#B91C1C] transition-colors"
            >
              <PhoneOff className="h-4 w-4" />
              <span>Leave</span>
            </button>

            {/* Microphone Toggle */}
            <button
              type="button"
              onClick={() => void toggleMic()}
              disabled={status === 'requesting'}
              aria-pressed={!micEnabled}
              aria-label={micEnabled ? 'Mute microphone' : 'Unmute microphone'}
              className={`inline-flex h-11 min-w-[44px] items-center justify-center gap-2 rounded-xl px-3.5 text-xs sm:text-sm font-medium transition-colors disabled:opacity-50 ${
                micEnabled
                  ? 'bg-slate-100 dark:bg-white/[0.07] text-slate-900 dark:text-white hover:bg-slate-200 dark:hover:bg-white/[0.12]'
                  : 'bg-rose-50 dark:bg-rose-600/20 border border-rose-300 dark:border-rose-500/40 text-rose-700 dark:text-rose-200'
              }`}
            >
              {micEnabled ? (
                <Mic className="h-4 w-4 text-[#7C3AED] dark:text-[#A78BFA]" />
              ) : (
                <MicOff className="h-4 w-4" />
              )}
              <span className="hidden sm:inline">
                {micEnabled ? 'Mic' : audioLost ? 'Mic Lost' : 'Muted'}
              </span>
            </button>

            {/* Camera Toggle */}
            <button
              type="button"
              onClick={() => void toggleCamera()}
              disabled={status === 'requesting'}
              aria-pressed={!cameraEnabled}
              aria-label={cameraEnabled ? 'Turn camera off' : 'Turn camera on'}
              className={`inline-flex h-11 min-w-[44px] items-center justify-center gap-2 rounded-xl px-3.5 text-xs sm:text-sm font-medium transition-colors disabled:opacity-50 ${
                cameraEnabled
                  ? 'bg-slate-100 dark:bg-white/[0.07] text-slate-900 dark:text-white hover:bg-slate-200 dark:hover:bg-white/[0.12]'
                  : 'bg-rose-50 dark:bg-rose-600/20 border border-rose-300 dark:border-rose-500/40 text-rose-700 dark:text-rose-200'
              }`}
            >
              {cameraEnabled ? (
                <Video className="h-4 w-4 text-[#7C3AED] dark:text-[#A78BFA]" />
              ) : (
                <VideoOff className="h-4 w-4" />
              )}
              <span className="hidden sm:inline">
                {cameraEnabled ? 'Camera' : 'Cam Off'}
              </span>
            </button>
          </div>

          {/* Report Control */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setReportModalOpen(true)}
              disabled={!activeRoomId}
              aria-label="Report participant"
              className="inline-flex h-11 min-w-[44px] items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-white/[0.04] px-3.5 text-xs sm:text-sm font-medium text-slate-700 dark:text-[#E4E4E7] hover:border-amber-400 dark:hover:border-amber-500/40 hover:text-amber-700 dark:hover:text-amber-300 transition-colors disabled:opacity-45"
            >
              <Flag className="h-4 w-4" />
              <span>Report</span>
            </button>
          </div>
        </footer>
      </main>

      {/* Report Modal */}
      {reportModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="report-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <div
            className="fixed inset-0 bg-black/75 backdrop-blur-sm"
            onClick={() => setReportModalOpen(false)}
          />
          <div className="relative z-10 w-full max-w-md rounded-2xl border border-slate-200 dark:border-white/12 bg-white dark:bg-[#0D0D13] p-6 shadow-2xl animate-panel-enter">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-xs font-semibold text-amber-600 dark:text-amber-300">
                  Safety & Moderation
                </p>
                <h2
                  id="report-modal-title"
                  className="mt-1 font-display text-lg font-semibold text-slate-900 dark:text-white"
                >
                  Report Participant
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setReportModalOpen(false)}
                aria-label="Close report dialog"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-white/5"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleReportSubmit} className="mt-4 space-y-4">
              <div className="space-y-2">
                {REPORT_REASONS.map((reason) => (
                  <label
                    key={reason}
                    className={`flex items-center gap-3 rounded-xl border px-3.5 py-2.5 text-xs cursor-pointer transition-colors ${
                      reportReason === reason
                        ? 'border-[#8B5CF6] bg-[#8B5CF6]/10 text-slate-900 dark:text-white'
                        : 'border-slate-200 dark:border-white/10 text-slate-600 dark:text-[#A1A1AA]'
                    }`}
                  >
                    <input
                      type="radio"
                      name="report-reason"
                      checked={reportReason === reason}
                      onChange={() => setReportReason(reason)}
                      className="accent-[#7C3AED]"
                    />
                    <span>{reason}</span>
                  </label>
                ))}
              </div>

              <div>
                <label
                  htmlFor="report-details"
                  className="block text-xs font-medium text-slate-700 dark:text-[#E4E4E7]"
                >
                  Details (optional)
                </label>
                <textarea
                  id="report-details"
                  rows={3}
                  value={reportDetails}
                  onChange={(e) => setReportDetails(e.target.value)}
                  placeholder="Describe what happened..."
                  className="mt-1.5 w-full rounded-xl border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-[#050507] px-3.5 py-2.5 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-[#52525B] focus:border-[#8B5CF6] focus:outline-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setReportModalOpen(false)}
                  className="rounded-xl border border-slate-200 dark:border-white/10 px-4 py-2 text-xs font-medium text-slate-600 dark:text-[#A1A1AA] hover:text-slate-900 dark:hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-[#7C3AED] px-4 py-2 text-xs font-semibold text-white hover:bg-[#6D28D9]"
                >
                  Submit Report
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
