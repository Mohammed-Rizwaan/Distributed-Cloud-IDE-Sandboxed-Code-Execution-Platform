import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import pty from 'node-pty';
import { env } from '../config/env.js';
import { containerManager } from './containerManager.js';

/**
 * Interactive Terminal session attached strictly to a running Docker container
 * via `node-pty` running `<dockerBin> exec -it -e CLOUDIDE_TERM_ID=<id> <containerId> /bin/bash`.
 *
 * Never spawns a host shell.
 * On disconnect/kill, terminates the local docker exec client AND kills `/bin/bash`
 * plus all of its child processes inside the container via the `CLOUDIDE_TERM_ID` marker.
 */
export class PtySession extends EventEmitter {
  constructor({ sessionId, workspaceId, containerId, cols = 80, rows = 24 }) {
    super();
    this.sessionId = sessionId;
    this.workspaceId = String(workspaceId);
    this.containerId = containerId;
    this.cols = Math.max(20, Math.min(Number(cols) || 80, 400));
    this.rows = Math.max(5, Math.min(Number(rows) || 24, 200));
    this.closed = false;
    this._exited = false;
    this.createdAt = new Date().toISOString();
    this._pty = null;
  }

  start() {
    const args = [
      'exec',
      '-it',
      '-u',
      '1001:1001',
      '-w',
      '/workspace',
      '-e',
      `CLOUDIDE_TERM_ID=${this.sessionId}`,
      '-e',
      'HOME=/workspace',
      '-e',
      'TERM=xterm-256color',
      this.containerId,
      '/bin/bash',
    ];

    const dockerCliHost =
      process.platform === 'win32' && env.dockerHost.startsWith('//./pipe/')
        ? `npipe://${env.dockerHost}`
        : env.dockerHost;

    this._pty = pty.spawn(env.dockerBin, args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      ...(process.platform === 'win32' ? { useConptyDll: true } : {}),
      env: {
        ...process.env,
        DOCKER_HOST: dockerCliHost,
      },
    });

    containerManager.registerTerminal(this.workspaceId);

    this._pty.onData((data) => {
      if (!this.closed) {
        this.emit('data', data);
      }
    });

    this._pty.onExit(({ exitCode }) => {
      this._exited = true;
      if (this.closed) return;
      this.closed = true;
      containerManager.unregisterTerminal(this.workspaceId);
      // Best-effort cleanup of any child processes left behind by the shell
      containerManager
        .killByEnvMarker(this.containerId, 'CLOUDIDE_TERM_ID', this.sessionId)
        .catch(() => {});
      this.emit('exit', { exitCode: exitCode ?? 0 });
    });
  }

  write(data) {
    if (this.closed || !this._pty || typeof data !== 'string') return;
    const rec = containerManager.activeEnvironments.get(this.workspaceId);
    if (rec) rec.lastUsedAt = new Date().toISOString();
    this._pty.write(data);
  }

  resize(cols, rows) {
    this.cols = Math.max(20, Math.min(Number(cols) || 80, 400));
    this.rows = Math.max(5, Math.min(Number(rows) || 24, 200));
    if (this._pty && !this.closed) {
      try {
        this._pty.resize(this.cols, this.rows);
      } catch {
        // Ignore race when PTY is closing
      }
    }
  }

  async kill() {
    if (this.closed) return;
    this.closed = true;
    containerManager.unregisterTerminal(this.workspaceId);

    if (this._pty && !this._exited) {
      try {
        this._pty.kill();
      } catch {
        // Ignore already-closed PTY
      }
    }

    await containerManager
      .killByEnvMarker(this.containerId, 'CLOUDIDE_TERM_ID', this.sessionId)
      .catch(() => {});

    this.emit('exit', { exitCode: 0 });
  }

  toJSON() {
    return {
      sessionId: this.sessionId,
      workspaceId: this.workspaceId,
      containerId: this.containerId.slice(0, 12),
      cols: this.cols,
      rows: this.rows,
      shell: '/bin/bash',
      closed: this.closed,
      createdAt: this.createdAt,
    };
  }
}

/**
 * Manages active Docker exec PTY sessions with a per-workspace limit.
 */
export class PtyManager {
  constructor() {
    /** @type {Map<string, PtySession>} */
    this.sessions = new Map();
  }

  createSession({ workspaceId, containerId, cols = 80, rows = 24 }) {
    const id = String(workspaceId);
    const activeForWs = Array.from(this.sessions.values()).filter(
      (s) => s.workspaceId === id && !s.closed
    );
    if (activeForWs.length >= env.maxTerminalsPerWorkspace) {
      const err = new Error(
        `Maximum concurrent terminals (${env.maxTerminalsPerWorkspace}) reached for this workspace.`
      );
      err.status = 429;
      throw err;
    }

    const sessionId = `pty-${crypto.randomUUID().slice(0, 12)}`;
    const session = new PtySession({ sessionId, workspaceId: id, containerId, cols, rows });
    session.once('exit', () => {
      this.sessions.delete(sessionId);
    });
    this.sessions.set(sessionId, session);
    session.start();
    return session;
  }

  listSessions(workspaceId) {
    const all = Array.from(this.sessions.values()).filter((s) => !s.closed);
    return workspaceId ? all.filter((s) => s.workspaceId === String(workspaceId)) : all;
  }

  async killSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    this.sessions.delete(sessionId);
    await s.kill();
    return true;
  }

  async killWorkspaceSessions(workspaceId) {
    const id = String(workspaceId);
    const toKill = Array.from(this.sessions.values()).filter((s) => s.workspaceId === id);
    await Promise.all(toKill.map((s) => this.killSession(s.sessionId)));
  }

  async killAll() {
    const toKill = Array.from(this.sessions.values());
    await Promise.all(toKill.map((s) => this.killSession(s.sessionId)));
  }
}

export const ptyManager = new PtyManager();
