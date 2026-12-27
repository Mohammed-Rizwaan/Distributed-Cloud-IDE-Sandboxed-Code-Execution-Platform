import { WebSocketServer } from 'ws';
import { containerManager } from '../services/containerManager.js';
import { ptyManager } from '../services/ptyManager.js';
import { LspSession } from '../services/lspProxy.js';
import { scriptRunner } from '../services/scriptRunner.js';
import { yjsRelay } from './yjsRelay.js';
import { getTemplateBySlug, getWorkspace, listWorkspaceFiles } from '../services/workspaceStore.js';

/**
 * Attaches multiplexed WebSocket handlers onto an existing HTTP server.
 *
 * Endpoints:
 * - /ws/pty?workspaceId=<id>&cols=<n>&rows=<n>   (interactive terminal stdin/stdout/stderr)
 * - /ws/lsp?language=<lang>                      (JSON-RPC 2.0 LSP proxy)
 * - /ws/yjs?room=<roomId>                        (Yjs CRDT real-time collaboration)
 * - /ws/exec                                     (sub-second streaming script runner)
 *
 * @param {import('node:http').Server} server
 */
export function attachWebSocketRouter(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (!['/ws/pty', '/ws/lsp', '/ws/yjs', '/ws/exec'].includes(pathname)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, url);
    });
  });

  wss.on('connection', async (ws, _req, url) => {
    const pathname = url.pathname;

    // 1. Interactive Terminal PTY Multiplexing
    if (pathname === '/ws/pty') {
      const workspaceId = url.searchParams.get('workspaceId') || 'default';
      const cols = Number.parseInt(url.searchParams.get('cols') || '80', 10);
      const rows = Number.parseInt(url.searchParams.get('rows') || '24', 10);

      let cwd;
      try {
        const wsRecord = await getWorkspace(workspaceId);
        if (wsRecord) {
          const tpl = await getTemplateBySlug(wsRecord.templateSlug);
          const files = await listWorkspaceFiles(workspaceId);
          const envRec = await containerManager.spawnEnvironment(workspaceId, tpl, files);
          cwd = envRec.workspaceDir;
        } else {
          cwd = await containerManager.ensureWorkspaceDir(workspaceId);
        }

        const session = await ptyManager.createSession({ workspaceId, cwd, cols, rows });
        ws.send(JSON.stringify({ type: 'ready', session: session.toJSON() }));

        const onData = ({ stream, data }) => {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'output', stream, data }));
          }
        };
        const onExit = ({ exitCode }) => {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'exit', exitCode }));
            ws.close();
          }
        };

        session.on('data', onData);
        session.once('exit', onExit);

        ws.on('message', (raw) => {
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

        ws.on('close', () => {
          session.off('data', onData);
          session.off('exit', onExit);
          ptyManager.killSession(session.sessionId);
        });
      } catch (err) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'error', error: err.message }));
          ws.close();
        }
      }
      return;
    }

    // 2. Language Server Protocol (LSP) JSON-RPC Proxy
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

    // 3. Yjs CRDT Real-Time Collaboration Relay
    if (pathname === '/ws/yjs') {
      const room = url.searchParams.get('room') || 'default-room';
      yjsRelay.attach(room, ws);
      return;
    }

    // 4. Sub-Second Incremental Script Runner Streaming
    if (pathname === '/ws/exec') {
      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type !== 'run') return;

          ws.send(JSON.stringify({ type: 'start', requestId: msg.requestId || null, ts: Date.now() }));
          const result = await scriptRunner.run({
            language: msg.language || 'javascript',
            code: msg.code || '',
            timeoutMs: msg.timeoutMs,
            onChunk: ({ stream, data }) => {
              if (ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'chunk', requestId: msg.requestId || null, stream, data }));
              }
            },
          });

          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'done', requestId: msg.requestId || null, result }));
          }
        } catch (err) {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'error', error: err.message }));
          }
        }
      });
    }
  });

  return wss;
}
