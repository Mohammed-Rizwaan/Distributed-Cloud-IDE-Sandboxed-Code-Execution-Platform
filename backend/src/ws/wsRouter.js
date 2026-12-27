import { WebSocketServer } from 'ws';
import { env } from '../config/env.js';
import { LspSession } from '../services/lspProxy.js';
import { yjsRelay } from './yjsRelay.js';

const ALLOWED_WS_PATHS = ['/ws/pty', '/ws/lsp', '/ws/yjs'];

/**
 * Checks whether an incoming WebSocket Origin header is on the strict allowlist.
 *
 * @param {string|undefined} origin
 * @returns {boolean}
 */
export function isAllowedOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  return env.allowedOrigins.includes(origin);
}

/**
 * Attaches multiplexed WebSocket handlers onto an existing HTTP server.
 *
 * Endpoints:
 * - /ws/pty   (disabled in Phase 1; returns Phase 2 message)
 * - /ws/lsp   (unchanged in Phase 1)
 * - /ws/yjs   (unchanged in Phase 1)
 *
 * /ws/exec has been removed (no host execution).
 *
 * @param {import('node:http').Server} server
 */
export function attachWebSocketRouter(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    if (!ALLOWED_WS_PATHS.includes(pathname)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, url);
    });
  });

  wss.on('connection', (ws, _req, url) => {
    const pathname = url.pathname;

    // 1. Interactive Terminal PTY (disabled until Phase 2 container exec PTY)
    if (pathname === '/ws/pty') {
      if (ws.readyState === 1) {
        ws.send(
          JSON.stringify({
            type: 'error',
            error: 'Interactive container terminal is available in Phase 2.',
          })
        );
        ws.close(1013, 'Available in Phase 2');
      }
      return;
    }

    // 2. Language Server Protocol (LSP) JSON-RPC Proxy (unchanged in Phase 1)
    if (pathname === '/ws/lsp') {
      const language = url.searchParams.get('language') || 'javascript';
      const lsp = new LspSession({
        language,
        send: (payload) => {
          if (ws.readyState === 1) ws.send(JSON.stringify(payload));
        },
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          lsp.handleMessage(msg);
        } catch (err) {
          if (ws.readyState === 1) {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: `Parse error: ${err.message}` },
              })
            );
          }
        }
      });
      return;
    }

    // 3. Yjs CRDT Real-Time Collaboration Relay (unchanged in Phase 1)
    if (pathname === '/ws/yjs') {
      const room = url.searchParams.get('room') || 'default-room';
      yjsRelay.attach(room, ws);
    }
  });

  return wss;
}
