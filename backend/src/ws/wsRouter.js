import mongoose from 'mongoose';
import { WebSocketServer } from 'ws';
import { env } from '../config/env.js';
import { authenticateRequest } from '../services/authService.js';
import { containerManager } from '../services/containerManager.js';
import { ptyManager } from '../services/ptyManager.js';
import { LspSession } from '../services/lspProxy.js';
import {
  getTemplateBySlug,
  getWorkspace,
  isWorkspaceMember,
  listWorkspaceFiles,
  normalizeWorkspacePath,
} from '../services/workspaceStore.js';
import { FileNode } from '../models/FileNode.js';
import { yjsRelay } from './yjsRelay.js';

const ALLOWED_WS_PATHS = ['/ws/pty', '/ws/lsp', '/ws/yjs'];

/** @type {Map<string, Set<import('ws').WebSocket>>} */
const socketsBySession = new Map();
/** @type {Map<string, Set<import('ws').WebSocket>>} */
const socketsByWorkspaceUser = new Map();

function registerWsSocket(ws, { sid, userId, workspaceId, expiresAt }) {
  ws._authSid = sid;
  ws._authUserId = userId;
  ws._authWorkspaceId = workspaceId;
  ws._authExpiresAt = expiresAt;

  if (!socketsBySession.has(sid)) socketsBySession.set(sid, new Set());
  socketsBySession.get(sid).add(ws);

  const wsUserKey = `${workspaceId}:${userId}`;
  if (!socketsByWorkspaceUser.has(wsUserKey)) socketsByWorkspaceUser.set(wsUserKey, new Set());
  socketsByWorkspaceUser.get(wsUserKey).add(ws);

  ws.once('close', () => {
    const sSet = socketsBySession.get(sid);
    if (sSet) {
      sSet.delete(ws);
      if (sSet.size === 0) socketsBySession.delete(sid);
    }
    const wuSet = socketsByWorkspaceUser.get(wsUserKey);
    if (wuSet) {
      wuSet.delete(ws);
      if (wuSet.size === 0) socketsByWorkspaceUser.delete(wsUserKey);
    }
  });
}

export function disconnectSessionSockets(sid) {
  const set = socketsBySession.get(String(sid));
  if (!set) return;
  for (const ws of [...set]) {
    try {
      ws.close(4001, 'Session logged out');
    } catch {}
  }
  socketsBySession.delete(String(sid));
}

export function disconnectUserFromWorkspace(workspaceId, userId) {
  const key = `${String(workspaceId)}:${String(userId)}`;
  const set = socketsByWorkspaceUser.get(key);
  if (!set) return;
  for (const ws of [...set]) {
    try {
      ws.close(4003, 'Workspace access revoked');
    } catch {}
  }
  socketsByWorkspaceUser.delete(key);
}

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
 * - /ws/pty?workspaceId=<id>&cols=<n>&rows=<n>   (Docker exec -it /bin/bash via node-pty)
 * - /ws/lsp?language=<lang>                      (unchanged in Phase 2)
 * - /ws/yjs?room=<roomId>                        (unchanged in Phase 2)
 *
 * @param {import('node:http').Server} server
 */
export function attachWebSocketRouter(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  // Periodically close any WebSocket whose session has expired
  const expiryTimer = setInterval(() => {
    const now = Date.now();
    for (const set of socketsBySession.values()) {
      for (const ws of [...set]) {
        if (ws._authExpiresAt && ws._authExpiresAt <= now) {
          try {
            ws.close(4001, 'Session expired');
          } catch {}
        }
      }
    }
  }, 5_000);
  if (expiryTimer.unref) expiryTimer.unref();

  server.on('upgrade', async (req, socket, head) => {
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

    const auth = await authenticateRequest(req).catch(() => null);
    if (!auth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const workspaceId = (url.searchParams.get('workspaceId') || '').trim();
    if (!workspaceId || !mongoose.Types.ObjectId.isValid(workspaceId)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const wsRecord = await getWorkspace(workspaceId).catch(() => null);
    if (!wsRecord) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isWorkspaceMember(wsRecord, auth.user.id)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      registerWsSocket(ws, {
        sid: auth.sid,
        userId: auth.user.id,
        workspaceId,
        expiresAt: auth.expiresAt,
      });
      wss.emit('connection', ws, req, url);
    });
  });

  wss.on('connection', async (ws, _req, url) => {
    const pathname = url.pathname;

    // 1. Interactive Terminal PTY inside the workspace's Docker container
    if (pathname === '/ws/pty') {
      const workspaceId = (url.searchParams.get('workspaceId') || '').trim();
      const cols = Number.parseInt(url.searchParams.get('cols') || '80', 10);
      const rows = Number.parseInt(url.searchParams.get('rows') || '24', 10);

      if (!workspaceId || !mongoose.Types.ObjectId.isValid(workspaceId)) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'error', error: 'Invalid workspaceId' }));
          ws.close(1008, 'Invalid workspaceId');
        }
        return;
      }

      let session = null;
      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (session) {
          ptyManager.killSession(session.sessionId).catch(() => {});
        }
      };

      ws.on('close', cleanup);
      ws.on('error', cleanup);

      try {
        const wsRecord = await getWorkspace(workspaceId);
        if (!wsRecord) {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'error', error: 'Workspace not found' }));
            ws.close(1008, 'Workspace not found');
          }
          return;
        }

        const template = await getTemplateBySlug(wsRecord.templateSlug);
        const files = await listWorkspaceFiles(workspaceId);
        const envRecord = await containerManager.spawnEnvironment(workspaceId, template, files, {
          ownerId: wsRecord.ownerId,
        });

        // If client disconnected while container was starting, don't leak a PTY
        if (ws.readyState !== 1) return;

        session = ptyManager.createSession({
          workspaceId,
          containerId: envRecord.containerId,
          cols,
          rows,
        });

        ws.send(JSON.stringify({ type: 'ready', session: session.toJSON() }));

        const onData = (data) => {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'output', data }));
          }
        };
        const onExit = ({ exitCode }) => {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'exit', exitCode }));
            ws.close(1000, 'Terminal exited');
          }
        };

        session.on('data', onData);
        session.once('exit', onExit);

        ws.on('message', (raw) => {
          if (!session || session.closed) return;
          try {
            const msg = JSON.parse(raw.toString('utf8'));
            if (msg.type === 'input' && typeof msg.data === 'string') {
              session.write(msg.data);
            } else if (msg.type === 'resize') {
              session.resize(msg.cols, msg.rows);
            } else if (msg.type === 'ping') {
              ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
            }
          } catch {
            // Raw text input fallback
            session.write(raw.toString('utf8'));
          }
        });
      } catch (err) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'error', error: err.message || 'Failed to start terminal' }));
          ws.close(1011, 'Terminal start failed');
        }
      }
      return;
    }

    // 2. Real Language Server Protocol (LSP) WebSocket-to-container-stdio proxy
    if (pathname === '/ws/lsp') {
      const workspaceId = (url.searchParams.get('workspaceId') || '').trim();
      const language = (url.searchParams.get('language') || 'javascript').trim();

      if (!workspaceId || !mongoose.Types.ObjectId.isValid(workspaceId)) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Invalid workspaceId' } }));
          ws.close(1008, 'Invalid workspaceId');
        }
        return;
      }

      let lsp = null;
      let cleaned = false;
      let ready = false;
      const earlyMessages = [];
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (lsp) {
          lsp.dispose().catch(() => {});
        }
      };

      const dispatchMessage = (raw) => {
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
      };

      // Buffer messages arriving while the LSP container is starting up
      ws.on('message', (raw) => {
        if (!ready || !lsp) {
          earlyMessages.push(raw);
          return;
        }
        dispatchMessage(raw);
      });
      ws.on('close', cleanup);
      ws.on('error', cleanup);

      try {
        const wsRecord = await getWorkspace(workspaceId);
        if (!wsRecord) {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Workspace not found' } }));
            ws.close(1008, 'Workspace not found');
          }
          return;
        }

        lsp = new LspSession({
          workspaceId,
          language,
          send: (payload) => {
            if (ws.readyState === 1) ws.send(JSON.stringify(payload));
          },
        });
        await lsp.start();

        if (ws.readyState !== 1) {
          cleanup();
          return;
        }

        ready = true;
        while (earlyMessages.length > 0) {
          dispatchMessage(earlyMessages.shift());
        }
      } catch (err) {
        cleanup();
        if (ws.readyState === 1) {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32000, message: err.message || 'Failed to start language server' },
            })
          );
          ws.close(1011, 'LSP start failed');
        }
      }
      return;
    }

    // 3. Yjs CRDT Real-Time Collaboration Relay (validated workspace & file, load once from MongoDB)
    if (pathname === '/ws/yjs') {
      const workspaceId = (url.searchParams.get('workspaceId') || '').trim();
      const rawPath = (url.searchParams.get('path') || '').trim();

      if (!workspaceId || !mongoose.Types.ObjectId.isValid(workspaceId)) {
        ws.close(1008, 'Invalid workspaceId');
        return;
      }

      let normPath;
      try {
        normPath = normalizeWorkspacePath(rawPath);
      } catch {
        ws.close(1008, 'Invalid file path');
        return;
      }

      // Buffer binary frames arriving while MongoDB validates the workspace & file
      const earlyYjsFrames = [];
      let yjsAttached = false;
      const earlyHandler = (data) => {
        if (!yjsAttached) earlyYjsFrames.push(data);
      };
      ws.on('message', earlyHandler);

      try {
        const wsRecord = await getWorkspace(workspaceId);
        if (!wsRecord) {
          ws.close(1008, 'Workspace not found');
          return;
        }
        const fileDoc = await FileNode.findOne({ workspaceId, path: normPath, type: 'file' }).lean();
        if (!fileDoc) {
          ws.close(1008, 'File not found');
          return;
        }
        yjsAttached = true;
        ws.off('message', earlyHandler);
        await yjsRelay.attachAsync(workspaceId, normPath, ws, earlyYjsFrames);
      } catch (err) {
        console.error('[yjs] Attach error:', err.message);
        ws.close(1011, 'Collaboration error');
      }
    }
  });

  return wss;
}
