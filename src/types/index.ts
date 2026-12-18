export type AppRoute = 'welcome' | 'room';

export type ThemeMode = 'dark' | 'light';

export type ConnectionStatus =
  | 'idle'
  | 'waiting'
  | 'negotiating'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed';

export interface ChatMessage {
  id: string;
  sender: 'you' | 'peer';
  body: string;
  timestamp: string;
}

export interface ModerationReport {
  id: string;
  reason: string;
  details: string;
  createdAt: string;
}
