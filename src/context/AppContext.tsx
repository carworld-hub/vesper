import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { testFirestoreConnection } from '../firebase';
import { useMatchmakingRtc } from '../hooks/useMatchmakingRtc';
import { AppRoute, ChatMessage, ConnectionStatus, ThemeMode } from '../types';

const THEME_STORAGE_KEY = 'vesper_session_theme';
const AGE_GATE_STORAGE_KEY = 'vesper_age_confirmed';

interface AppContextValue {
  route: AppRoute;
  navigate: (route: AppRoute) => void;
  theme: ThemeMode;
  toggleTheme: () => void;
  ageConfirmed: boolean;
  confirmAdultAndStart: () => void;
  onlineCount: number;
  wsConnected: boolean;
  matchStatus: ConnectionStatus;
  connectionError: string | null;
  activeRoomId: string | null;
  peerRole: 'caller' | 'callee' | null;
  remoteStream: MediaStream | null;
  remoteHasVideo: boolean;
  messages: ChatMessage[];
  toastMessage: string | null;
  dismissToast: () => void;
  showToast: (message: string) => void;
  syncLocalStream: (stream: MediaStream | null) => void;
  sendChatMessage: (body: string) => void;
  reportPeer: (reason: string, details: string) => void;
  skipMatch: () => void;
  retryConnection: () => void;
  leaveRoom: () => void;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

function getInitialTheme(): ThemeMode {
  try {
    const saved = sessionStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore storage errors
  }
  return 'dark';
}

function getInitialAgeConfirmed(): boolean {
  try {
    return sessionStorage.getItem(AGE_GATE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [route, setRoute] = useState<AppRoute>('welcome');
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [ageConfirmed, setAgeConfirmed] = useState<boolean>(getInitialAgeConfirmed);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => setToastMessage(msg), []);
  const dismissToast = useCallback(() => setToastMessage(null), []);

  const {
    wsConnected,
    onlineCount,
    matchStatus,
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
  } = useMatchmakingRtc({ onToast: showToast });

  useEffect(() => {
    void testFirestoreConnection();
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      sessionStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  const navigate = (nextRoute: AppRoute) => {
    if (nextRoute !== 'welcome' && !ageConfirmed) {
      setRoute('welcome');
      return;
    }
    setRoute(nextRoute);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const confirmAdultAndStart = () => {
    setAgeConfirmed(true);
    try {
      sessionStorage.setItem(AGE_GATE_STORAGE_KEY, 'true');
    } catch {
      // ignore storage errors
    }
    startSession();
    setRoute('room');
  };

  const leaveRoom = () => {
    leaveSession();
    setRoute('welcome');
  };

  return (
    <AppContext.Provider
      value={{
        route,
        navigate,
        theme,
        toggleTheme,
        ageConfirmed,
        confirmAdultAndStart,
        onlineCount,
        wsConnected,
        matchStatus,
        connectionError,
        activeRoomId,
        peerRole,
        remoteStream,
        remoteHasVideo,
        messages,
        toastMessage,
        dismissToast,
        showToast,
        syncLocalStream,
        sendChatMessage,
        reportPeer,
        skipMatch,
        retryConnection,
        leaveRoom,
      }}
    >
      {children}
    </AppContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used inside AppProvider');
  }
  return ctx;
}
