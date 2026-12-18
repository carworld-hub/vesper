import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { WebSocketServer } from 'ws';
import { PrivateRoomCoordinator } from './server/roomCoordinator.ts';
import {
  buildScopedIceServers,
  isAllowedWebSocketOrigin,
  SlidingWindowLimiter,
  verifyParticipantToken,
} from './server/security.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || '3000');

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  const coordinator = new PrivateRoomCoordinator();
  const rtcConfigLimiter = new SlidingWindowLimiter(60_000, 30);

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: 'ok',
      onlineCount: coordinator.getOnlineCount(),
      activeRooms: coordinator.getActiveRoomCount(),
    });
  });

  // Scoped RTC configuration endpoint: never exposes permanent TURN shared secrets.
  // Returns Google STUN fallback unauthenticated, and time-limited/scoped TURN only to verified active participants.
  const handleRtcConfig = (req: express.Request, res: express.Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const clientIp = req.ip || 'unknown';
    if (!rtcConfigLimiter.allow(clientIp)) {
      res.status(429).json({ error: 'Too many RTC config requests.' });
      return;
    }

    const authHeader = req.headers.authorization;
    const bearerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : null;
    const bodyToken =
      req.body && typeof req.body === 'object' && typeof (req.body as Record<string, unknown>).sessionToken === 'string'
        ? ((req.body as Record<string, unknown>).sessionToken as string)
        : null;

    const participantId = verifyParticipantToken(bearerToken || bodyToken);
    const config = buildScopedIceServers(participantId);

    res.json({
      iceServers: config.iceServers,
      hasTurn: config.hasTurn,
      ttlSeconds: config.ttlSeconds,
      scoped: Boolean(participantId),
    });
  };

  app.post('/api/rtc-config', handleRtcConfig);
  app.get('/api/rtc-config', handleRtcConfig);

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 128 * 1024,
  });

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (reqUrl.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    if (!isAllowedWebSocketOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  coordinator.startMaintenance(wss);

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/ws', `http://${req.headers.host || 'localhost'}`);
    const sessionToken = url.searchParams.get('token');
    const socketId = coordinator.registerConnection(ws, wss, sessionToken);

    ws.on('message', (data) => {
      coordinator.handleMessage(socketId, data.toString(), wss);
    });

    ws.on('close', () => {
      coordinator.handleDisconnect(socketId, wss);
    });

    ws.on('error', () => {
      coordinator.handleDisconnect(socketId, wss);
    });
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Vesper server listening on port ${PORT}`);
  });

  const shutdown = () => {
    coordinator.stopMaintenance();
    wss.close();
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void startServer();
