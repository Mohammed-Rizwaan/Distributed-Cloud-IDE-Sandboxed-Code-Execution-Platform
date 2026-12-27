import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { buildSanitizedEnv, inspectCommandSafety } from './sandboxPolicy.js';

let nodePtyModule = null;
let nodePtyChecked = false;

async function tryLoadNodePty() {
  if (nodePtyChecked) return nodePtyModule;
  nodePtyChecked = true;
  try {
    nodePtyModule = await import('node-pty');
  } catch {
    nodePtyModule = null;
  }
  return nodePtyModule;
}

/**
 * Represents a single interactive virtual terminal session bound to a workspace.
 * Supports bidirectional stdin/stdout/stderr streaming and resize events.
 */
export class PtySession extends EventEmitter {
  /**
   * @param {{ sessionId: string, workspaceId: string, cwd: string, cols?: number, rows?: number, backend?: string }} opts
   */
  constructor({ sessionId, workspaceId, cwd, cols = 80, rows = 24, backend = 'shell-stream' }) {
    super();
    this.sessionId = sessionId;
    this.workspaceId = workspaceId;
    this.cwd = cwd;
    this.cols = cols;
    this.rows = rows;
    this.backend = backend;
    this.closed = false;
    this.createdAt = new Date().toISOString();
    this.lastActivityAt = Date.now();
    this.bytesOut = 0;
    this.maxBytesPerSecond = 256 * 1024;
    this._windowBytes = 0;
    this._windowStart = Date.now();
    this._proc = null;
    this._pty = null;
    this._inputBuffer = '';
  }

  /**
   * Starts the underlying PTY (node-pty if available, otherwise piped shell).
   */
  async start() {
    const pty = await tryLoadNodePty();
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
    const args = isWin ? ['/Q'] : ['-i'];
    const safeEnv = buildSanitizedEnv(this.cwd);

    if (pty && typeof pty.spawn === 'function') {
      this.backend = 'node-pty';
      this._pty = pty.spawn(shell, args, {
        name: 'xterm-256color',
        cols: this.cols,
        rows: this.rows,
        cwd: this.cwd,
        env: safeEnv,
      });

      this._pty.onData((data) => this._emitOutput('stdout', data));
      this._pty.onExit(({ exitCode }) => this._handleExit(exitCode));
      return;
    }

    // Fallback: interactive stdio-piped shell (works everywhere with zero native addons)
    this.backend = 'stdio-shell';
    this._proc = spawn(shell, args, {
      cwd: this.cwd,
      env: safeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this._proc.stdout.on('data', (chunk) => this._emitOutput('stdout', chunk.toString('utf8')));
    this._proc.stderr.on('data', (chunk) => this._emitOutput('stderr', chunk.toString('utf8')));
    this._proc.on('error', (err) => {
      this._emitOutput('stderr', `\r\n[terminal error] ${err.message}\r\n`);
      this._handleExit(1);
    });
    this._proc.on('close', (code) => this._handleExit(code ?? 0));

    // Send initial banner
    this._emitOutput(
      'stdout',
      `\x1b[1;34mNimbusIDE Sandbox Terminal\x1b[0m (${this.backend} | cwd: /workspace)\r\n`
    );
  }

  _emitOutput(stream, data) {
    if (this.closed) return;
    const now = Date.now();
    this.lastActivityAt = now;

    if (now - this._windowStart >= 1000) {
      this._windowStart = now;
      this._windowBytes = 0;
    }

    const byteLen = Buffer.byteLength(data, 'utf8');
    if (this._windowBytes + byteLen > this.maxBytesPerSecond) {
      // Output flood protection
      return;
    }

    this._windowBytes += byteLen;
    this.bytesOut += byteLen;
    this.emit('data', { stream, data });
  }

  _handleExit(exitCode) {
    if (this.closed) return;
    this.closed = true;
    this.emit('exit', { exitCode: exitCode ?? 0 });
  }

  /**
   * Writes raw stdin data to the active terminal session.
   *
   * @param {string} data
   */
  write(data) {
    if (this.closed || typeof data !== 'string') return;
    this.lastActivityAt = Date.now();

    // Inspect completed lines for obvious escape patterns
    this._inputBuffer += data;
    if (this._inputBuffer.includes('\n') || this._inputBuffer.includes('\r')) {
      const lines = this._inputBuffer.split(/[\r\n]+/);
      this._inputBuffer = lines.pop() || '';
      for (const line of lines) {
        const safety = inspectCommandSafety(line);
        if (!safety.safe) {
          this._emitOutput(
            'stderr',
            `\r\n\x1b[1;31m[sandbox-policy] Blocked command (${safety.violations.join(', ')})\x1b[0m\r\n`
          );
          return;
        }
      }
    }

    if (this._pty) {
      this._pty.write(data);
    } else if (this._proc?.stdin && !this._proc.stdin.destroyed) {
      const normalized = process.platform === 'win32' ? data.replace(/\r(?!\n)/g, '\r\n') : data;
      this._proc.stdin.write(normalized);
    }
  }

  /**
   * Resizes the terminal dimensions.
   *
   * @param {number} cols
   * @param {number} rows
   */
  resize(cols, rows) {
    this.cols = Math.max(20, Math.min(Number(cols) || 80, 400));
    this.rows = Math.max(5, Math.min(Number(rows) || 24, 200));
    if (this._pty) {
      try {
        this._pty.resize(this.cols, this.rows);
      } catch {
        // Ignore resize race on closing PTY
      }
    }
  }

  /**
   * Terminates the terminal session cleanly.
   */
  kill() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this._pty) {
        this._pty.kill();
      } else if (this._proc) {
        this._proc.stdin?.end();
        this._proc.stdin?.destroy();
        this._proc.stdout?.destroy();
        this._proc.stderr?.destroy();
        this._proc.kill('SIGTERM');
        this._proc.unref?.();
        setTimeout(() => {
          try {
            if (this._proc && !this._proc.killed) this._proc.kill('SIGKILL');
          } catch {
            // Ignore already-exited process
          }
        }, 200).unref();
      }
    } catch {
      // Ignore cleanup errors
    }
    this.emit('exit', { exitCode: 0 });
  }

  toJSON() {
    return {
      sessionId: this.sessionId,
      workspaceId: this.workspaceId,
      backend: this.backend,
      cols: this.cols,
      rows: this.rows,
      closed: this.closed,
      bytesOut: this.bytesOut,
      createdAt: this.createdAt,
    };
  }
}

/**
 * Manages active virtual terminal sessions across all workspaces.
 */
export class PtyManager {
  constructor({ maxSessionsPerWorkspace = 5 } = {}) {
    /** @type {Map<string, PtySession>} */
    this.sessions = new Map();
    this.maxSessionsPerWorkspace = maxSessionsPerWorkspace;
  }

  /**
   * Creates and starts a new PTY session bound to a workspace sandbox directory.
   *
   * @param {{ workspaceId: string, cwd: string, cols?: number, rows?: number }} opts
   * @returns {Promise<PtySession>}
   */
  async createSession({ workspaceId, cwd, cols = 80, rows = 24 }) {
    const existingForWs = Array.from(this.sessions.values()).filter(
      (s) => s.workspaceId === workspaceId && !s.closed
    );
    if (existingForWs.length >= this.maxSessionsPerWorkspace) {
      throw new Error(`Maximum concurrent terminals (${this.maxSessionsPerWorkspace}) reached for workspace`);
    }

    const sessionId = `pty-${crypto.randomUUID().slice(0, 12)}`;
    const session = new PtySession({ sessionId, workspaceId, cwd, cols, rows });
    session.once('exit', () => {
      this.sessions.delete(sessionId);
    });
    this.sessions.set(sessionId, session);
    await session.start();
    return session;
  }

  getSession(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  listSessions(workspaceId) {
    const all = Array.from(this.sessions.values());
    return workspaceId ? all.filter((s) => s.workspaceId === workspaceId) : all;
  }

  killSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.kill();
    this.sessions.delete(sessionId);
    return true;
  }

  killWorkspaceSessions(workspaceId) {
    for (const [id, session] of this.sessions.entries()) {
      if (session.workspaceId === workspaceId) {
        session.kill();
        this.sessions.delete(id);
      }
    }
  }

  killAll() {
    for (const session of this.sessions.values()) {
      session.kill();
    }
    this.sessions.clear();
  }
}

export const ptyManager = new PtyManager();
