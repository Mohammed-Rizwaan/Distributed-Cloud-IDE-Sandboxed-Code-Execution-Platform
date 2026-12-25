import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { env } from '../config/env.js';
import { buildHardenedHostConfig, buildLspHostConfig, loadSeccompProfile } from './sandboxPolicy.js';

export const CONTAINER_LABELS = {
  MANAGED: 'cloudide.managed',
  SCOPE: 'cloudide.scope',
  WORKSPACE_ID: 'cloudide.workspaceId',
  ROLE: 'cloudide.role',
  LSP_LANG: 'cloudide.lspLanguage',
};

const ROLE_WORKSPACE = 'workspace';
const ROLE_RUN = 'run';
const ROLE_LSP = 'lsp';

const SANDBOX_USER = '1001:1001';

/**
 * Demultiplexes a complete Docker raw stream buffer (when Tty: false).
 * Each frame has an 8-byte header:
 *   byte 0: stream type (0=stdin, 1=stdout, 2=stderr)
 *   bytes 1-3: padding (0)
 *   bytes 4-7: big-endian uint32 payload length
 *
 * @param {Buffer} buffer
 * @returns {{ stdout: string, stderr: string }}
 */
export function demuxDockerStream(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { stdout: '', stderr: '' };
  }

  const stdoutChunks = [];
  const stderrChunks = [];
  const parser = createDockerStreamParser({
    onStdout: (chunk) => stdoutChunks.push(chunk),
    onStderr: (chunk) => stderrChunks.push(chunk),
  });
  parser.push(buffer);

  return {
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
  };
}

/**
 * Incremental parser for Docker multiplexed stream frames.
 * Handles headers and payloads split across arbitrary network chunks.
 */
export function createDockerStreamParser({ onStdout, onStderr }) {
  let pending = Buffer.alloc(0);

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);

      while (pending.length >= 8) {
        const streamType = pending[0];
        const isPaddingZero =
          pending[1] === 0 && pending[2] === 0 && pending[3] === 0;
        const payloadSize = pending.readUInt32BE(4);

        if ((streamType !== 0 && streamType !== 1 && streamType !== 2) || !isPaddingZero) {
          throw new Error('Invalid Docker multiplexed stream header');
        }
        if (pending.length < 8 + payloadSize) {
          return; // wait for more bytes
        }

        const payload = pending.subarray(8, 8 + payloadSize);
        pending = pending.subarray(8 + payloadSize);

        if (streamType === 1) {
          onStdout?.(payload);
        } else if (streamType === 2) {
          onStderr?.(payload);
        }
      }
    },
  };
}

// Inline Node scripts executed INSIDE the container as UID 1001 via argument arrays.
// Never uses shell interpolation. Checks every path segment with lstatSync to block symlinks.
const IN_CONTAINER_WRITE_FILE_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const rel = process.argv[1];
const isDir = process.argv[2] === 'directory';
if (!rel || typeof rel !== 'string' || rel.includes('\\0') || rel.startsWith('/')) {
  console.error('Invalid relative path'); process.exit(2);
}
const root = '/workspace';
const parts = rel.split('/').filter(Boolean);
if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) {
  console.error('Path traversal blocked'); process.exit(2);
}
let cur = root;
for (let i = 0; i < parts.length; i++) {
  cur = path.posix.join(cur, parts[i]);
  const isLast = i === parts.length - 1;
  try {
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      console.error('Refusing to follow symlink: ' + cur); process.exit(3);
    }
    if (!isLast && !st.isDirectory()) {
      console.error('Parent path is not a directory: ' + cur); process.exit(4);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    if (!isLast || isDir) {
      fs.mkdirSync(cur, { mode: 0o755 });
    }
  }
}
if (isDir) process.exit(0);
let expected = null;
const chunks = [];
let received = 0;
function writeAndExit(buf) {
  const fd = fs.openSync(cur, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o644);
  try {
    if (buf.length > 0) fs.writeFileSync(fd, buf);
  } finally {
    fs.closeSync(fd);
  }
  process.exit(0);
}
process.stdin.on('data', (c) => {
  chunks.push(c);
  received += c.length;
  if (expected === null && received >= 4) {
    const all = Buffer.concat(chunks);
    expected = all.readUInt32BE(0);
    if (all.length - 4 >= expected) {
      writeAndExit(all.subarray(4, 4 + expected));
    }
  } else if (expected !== null && received - 4 >= expected) {
    const all = Buffer.concat(chunks);
    writeAndExit(all.subarray(4, 4 + expected));
  }
});
process.stdin.on('end', () => {
  if (expected === null) writeAndExit(Buffer.alloc(0));
  const all = Buffer.concat(chunks);
  writeAndExit(all.subarray(4, 4 + Math.min(expected, all.length - 4)));
});
`;

const IN_CONTAINER_DELETE_PATH_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const rel = process.argv[1];
if (!rel || typeof rel !== 'string' || rel.includes('\\0') || rel.startsWith('/')) {
  console.error('Invalid relative path'); process.exit(2);
}
const root = '/workspace';
const parts = rel.split('/').filter(Boolean);
if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) {
  console.error('Path traversal blocked'); process.exit(2);
}
let cur = root;
for (let i = 0; i < parts.length - 1; i++) {
  cur = path.posix.join(cur, parts[i]);
  try {
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      console.error('Refusing to traverse symlink: ' + cur); process.exit(3);
    }
  } catch (e) {
    if (e.code === 'ENOENT') process.exit(0);
    throw e;
  }
}
const target = path.posix.join(cur, parts[parts.length - 1]);
fs.rmSync(target, { recursive: true, force: true });
`;

const IN_CONTAINER_RENAME_PATH_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const oldRel = process.argv[1];
const newRel = process.argv[2];
function validateAndWalk(rel, createParents) {
  if (!rel || typeof rel !== 'string' || rel.includes('\\0') || rel.startsWith('/')) {
    console.error('Invalid relative path'); process.exit(2);
  }
  const parts = rel.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) {
    console.error('Path traversal blocked'); process.exit(2);
  }
  let cur = '/workspace';
  for (let i = 0; i < parts.length; i++) {
    cur = path.posix.join(cur, parts[i]);
    const isLast = i === parts.length - 1;
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        console.error('Refusing to follow symlink: ' + cur); process.exit(3);
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      if (!isLast && createParents) {
        fs.mkdirSync(cur, { mode: 0o755 });
      }
    }
  }
  return cur;
}
const src = validateAndWalk(oldRel, false);
const dst = validateAndWalk(newRel, true);
if (!fs.existsSync(src)) { console.error('Source not found'); process.exit(4); }
fs.renameSync(src, dst);
`;

// Scans /proc/[0-9]*/environ for `KEY=VALUE` and SIGKILLs every matching PID
// (including detached setsid/daemonized children). Loops until none remain.
const IN_CONTAINER_KILL_BY_ENV_SCRIPT = `
const fs = require('node:fs');
const marker = Buffer.from(process.argv[1] + '=' + process.argv[2]);
const myPid = process.pid;
let totalKilled = 0;
for (let pass = 0; pass < 10; pass++) {
  const pids = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === myPid) continue;
    try {
      const environ = fs.readFileSync('/proc/' + entry + '/environ');
      let start = 0;
      let matched = false;
      while (start < environ.length) {
        let end = environ.indexOf(0, start);
        if (end === -1) end = environ.length;
        if (environ.subarray(start, end).equals(marker)) {
          matched = true;
          break;
        }
        start = end + 1;
      }
      if (matched) pids.push(pid);
    } catch {
      // Process may have exited
    }
  }
  if (pids.length === 0) break;
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
      totalKilled++;
    } catch {
      // Already exited
    }
  }
}
console.log(JSON.stringify({ killed: totalKilled }));
`;

// Computes total regular-file bytes inside /workspace (skips symlinks) for soft workspace quota checks.
const IN_CONTAINER_WORKSPACE_USAGE_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
let total = 0;
function walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = path.posix.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) total += st.size;
    } catch {
      // Ignore vanishing entries
    }
  }
}
walk('/workspace');
console.log(String(total));
`;

function normalizeRelPath(filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return '';
  const norm = path.posix.normalize(clean);
  if (norm === '.' || norm.startsWith('..') || norm.includes('/../') || norm.includes('\0')) {
    throw new Error(`Invalid relative workspace path: ${filePath}`);
  }
  return norm;
}

/**
 * Docker-only Ephemeral Container & Volume Lifecycle Manager.
 *
 * - Requires a reachable Docker Engine daemon; never falls back to host execution.
 * - Uses per-workspace Docker named volumes at /workspace (zero host bind mounts).
 * - Writes, renames, and deletes files via `docker exec` as UID 1001 with argument arrays
 *   and content piped over stdin (symlink-safe).
 * - Enforces one labeled container per workspace scoped to `env.containerLabelScope`.
 * - Tracks active terminal sessions so idle reaper never removes a container in use.
 * - Streams stdout/stderr separately and kills entire process trees via env marker on timeout/limit.
 */
export class ContainerManager {
  constructor() {
    /** @type {Map<string, object>} */
    this.activeEnvironments = new Map();
    /** @type {Map<string, Promise<object>>} */
    this.pendingSpawns = new Map();
    /** @type {Map<string, number>} */
    this.activeTerminalCounts = new Map();
    /** @type {Map<string, number>} */
    this.activeRunCounts = new Map();
    this.totalActiveRuns = 0;
    /** @type {Map<string, { containerId: string, workspaceId: string, language: string, key: string, refCount: number, lastUsedAt: string }>} */
    this.activeLspContainers = new Map();
    this._reaperTimer = null;
  }

  getVolumeName(workspaceId) {
    const safeId = String(workspaceId).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('Invalid workspaceId');
    return `cloudide-ws-${env.containerLabelScope}-${safeId}`;
  }

  registerTerminal(workspaceId) {
    const id = String(workspaceId);
    this.activeTerminalCounts.set(id, (this.activeTerminalCounts.get(id) || 0) + 1);
    const rec = this.activeEnvironments.get(id);
    if (rec) rec.lastUsedAt = new Date().toISOString();
  }

  unregisterTerminal(workspaceId) {
    const id = String(workspaceId);
    const next = (this.activeTerminalCounts.get(id) || 1) - 1;
    if (next <= 0) {
      this.activeTerminalCounts.delete(id);
    } else {
      this.activeTerminalCounts.set(id, next);
    }
    const rec = this.activeEnvironments.get(id);
    if (rec) rec.lastUsedAt = new Date().toISOString();
  }

  getActiveTerminalCount(workspaceId) {
    return this.activeTerminalCounts.get(String(workspaceId)) || 0;
  }

  _buildRequestOptions(method, apiPath, headers = {}, timeoutMs = env.dockerApiTimeoutMs) {
    const reqOptions = {
      method,
      path: apiPath,
      headers,
      timeout: timeoutMs,
    };

    if (env.dockerHost.startsWith('tcp://') || env.dockerHost.startsWith('http://')) {
      const url = new URL(env.dockerHost.replace(/^tcp:\/\//, 'http://'));
      reqOptions.hostname = url.hostname;
      reqOptions.port = Number(url.port || 2375);
    } else {
      reqOptions.socketPath = env.dockerHost.replace(/^unix:\/\//, '');
    }

    return reqOptions;
  }

  /**
   * Sends an HTTP request to the Docker Engine API with an explicit timeout.
   */
  dockerRequest(method, apiPath, body = null, options = {}) {
    const timeoutMs = options.timeoutMs ?? env.dockerApiTimeoutMs;
    const rawBuffer = options.rawBuffer === true;

    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const headers = {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      };
      const reqOptions = this._buildRequestOptions(method, apiPath, headers, timeoutMs);

      const req = http.request(reqOptions, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (rawBuffer) {
            resolve({ status: res.statusCode || 500, data: buf, headers: res.headers });
            return;
          }
          const raw = buf.toString('utf8');
          let parsed = raw;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            // Non-JSON response (e.g. /_ping -> "OK")
          }
          resolve({ status: res.statusCode || 500, data: parsed, headers: res.headers });
        });
      });

      req.on('timeout', () => {
        req.destroy(
          new Error(`Docker Engine API request timed out after ${timeoutMs}ms (${method} ${apiPath})`)
        );
      });
      req.on('error', reject);

      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * Runs a Docker exec instance using connection hijacking (`Upgrade: tcp`) so we can
   * stream stdin with EOF and read multiplexed stdout/stderr incrementally.
   */
  async _execStreamInternal(
    containerId,
    cmdArray,
    { stdinBuffer = null, envVars = [], timeoutMs = env.dockerExecTimeoutMs, maxOutputBytes = null, onStdout, onStderr, marker = null } = {}
  ) {
    const started = Date.now();
    const attachStdin = stdinBuffer !== null;

    const createRes = await this.dockerRequest(
      'POST',
      `/containers/${containerId}/exec`,
      {
        AttachStdin: attachStdin,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        User: SANDBOX_USER,
        WorkingDir: '/workspace',
        Env: envVars,
        Cmd: cmdArray,
      },
      { timeoutMs: env.dockerApiTimeoutMs }
    );

    if (createRes.status < 200 || createRes.status >= 300 || !createRes.data?.Id) {
      const detail = createRes.data?.message || `HTTP ${createRes.status}`;
      throw new Error(`Failed to create Docker exec instance: ${detail}`);
    }

    const execId = createRes.data.Id;
    const payload = JSON.stringify({ Detach: false, Tty: false });

    let stdoutTotal = '';
    let stderrTotal = '';
    let totalBytes = 0;
    let timedOut = false;
    let outputLimitExceeded = false;
    let killing = false;
    let settled = false;
    let activeSocket = null;
    let timer = null;

    const killAndFinish = async (reason) => {
      if (killing) return;
      killing = true;
      if (reason === 'timeout') timedOut = true;
      if (reason === 'output_limit') outputLimitExceeded = true;
      if (activeSocket && !activeSocket.destroyed) {
        activeSocket.destroy();
      }
      if (marker) {
        await this.killByEnvMarker(containerId, marker.key, marker.value).catch(() => {});
      }
    };

    await new Promise((resolve, reject) => {
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        Connection: 'Upgrade',
        Upgrade: 'tcp',
      };
      const reqOptions = this._buildRequestOptions(
        'POST',
        `/exec/${execId}/start`,
        headers,
        0
      );
      const req = http.request(reqOptions);

      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      timer = setTimeout(() => {
        killAndFinish('timeout').finally(() => finish());
      }, timeoutMs);

      const parser = createDockerStreamParser({
        onStdout: (chunk) => {
          if (outputLimitExceeded || timedOut || killing) return;
          totalBytes += chunk.length;
          if (maxOutputBytes !== null && totalBytes > maxOutputBytes) {
            killAndFinish('output_limit').finally(() => finish());
            return;
          }
          const text = chunk.toString('utf8');
          stdoutTotal += text;
          onStdout?.(text);
        },
        onStderr: (chunk) => {
          if (outputLimitExceeded || timedOut || killing) return;
          totalBytes += chunk.length;
          if (maxOutputBytes !== null && totalBytes > maxOutputBytes) {
            killAndFinish('output_limit').finally(() => finish());
            return;
          }
          const text = chunk.toString('utf8');
          stderrTotal += text;
          onStderr?.(text);
        },
      });

      req.on('upgrade', (_res, socket, head) => {
        activeSocket = socket;
        if (head && head.length > 0) {
          try {
            parser.push(head);
          } catch (e) {
            socket.destroy();
            finish(e);
            return;
          }
        }

        socket.on('data', (chunk) => {
          try {
            parser.push(chunk);
          } catch (e) {
            socket.destroy();
            finish(e);
          }
        });
        socket.on('end', () => {
          if (!killing) finish();
        });
        socket.on('close', () => {
          if (!killing) finish();
        });
        socket.on('error', (err) => {
          if (killing) return;
          if (timedOut || outputLimitExceeded) finish();
          else finish(err);
        });

        if (attachStdin) {
          const lenHeader = Buffer.alloc(4);
          lenHeader.writeUInt32BE(stdinBuffer.length, 0);
          socket.write(lenHeader);
          if (stdinBuffer.length > 0) {
            socket.write(stdinBuffer);
          }
          // Do NOT call socket.end() here: on Windows named pipes that can abort
          // reading stdout/stderr before Docker finishes. The container script reads
          // the exact 4-byte length prefix and exits cleanly, closing the stream.
        }
      });

      req.on('response', (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (res.statusCode && res.statusCode >= 400) {
            finish(new Error(`Docker exec start failed: HTTP ${res.statusCode} ${buf.toString('utf8')}`));
          } else {
            finish();
          }
        });
      });

      req.on('error', (err) => {
        if (timedOut || outputLimitExceeded) finish();
        else finish(err);
      });

      req.write(payload);
      req.end();
    });

    // If terminated early due to timeout/output limit, return immediately after killing marker
    if (timedOut || outputLimitExceeded) {
      return {
        exitCode: timedOut ? 124 : 137,
        stdout: stdoutTotal,
        stderr: stderrTotal,
        durationMs: Date.now() - started,
        timedOut,
        outputLimitExceeded,
        mode: 'docker',
      };
    }

    let inspect = await this.dockerRequest('GET', `/exec/${execId}/json`, null, {
      timeoutMs: env.dockerApiTimeoutMs,
    });
    const pollDeadline = Date.now() + 5000;
    while (inspect.data?.Running && Date.now() < pollDeadline) {
      await new Promise((r) => setTimeout(r, 50));
      inspect = await this.dockerRequest('GET', `/exec/${execId}/json`, null, {
        timeoutMs: env.dockerApiTimeoutMs,
      });
    }

    if (inspect.data?.ExitCode === null || inspect.data?.ExitCode === undefined) {
      throw new Error('Docker exec exited without reporting an exit code');
    }

    return {
      exitCode: inspect.data.ExitCode,
      stdout: stdoutTotal,
      stderr: stderrTotal,
      durationMs: Date.now() - started,
      timedOut: false,
      outputLimitExceeded: false,
      mode: 'docker',
    };
  }

  /**
   * Scans /proc inside the container and SIGKILLs all processes carrying `envKey=envValue`.
   * Guarantees even detached (setsid/double-forked) child processes are killed.
   *
   * @param {string} containerId
   * @param {string} envKey
   * @param {string} envValue
   */
  async killByEnvMarker(containerId, envKey, envValue) {
    return this._execStreamInternal(
      containerId,
      ['node', '-e', IN_CONTAINER_KILL_BY_ENV_SCRIPT, envKey, envValue],
      { timeoutMs: env.dockerApiTimeoutMs }
    );
  }

  /**
   * Checks whether the Docker Engine daemon is reachable right now.
   */
  async pingDocker() {
    try {
      const res = await this.dockerRequest('GET', '/_ping', null, {
        timeoutMs: Math.min(env.dockerApiTimeoutMs, 5000),
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  /**
   * Ensures Docker is reachable and throws a clear error if not.
   */
  async requireDocker() {
    const ok = await this.pingDocker();
    if (!ok) {
      throw new Error(
        'Docker Engine is unavailable. Start Docker Desktop (WSL2) and try again.'
      );
    }
  }

  /**
   * Ensures the configured sandbox image exists locally in Docker.
   */
  async ensureSandboxImage() {
    const image = env.sandboxImage;
    const res = await this.dockerRequest(
      'GET',
      `/images/${encodeURIComponent(image)}/json`,
      null,
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (res.status !== 200) {
      throw new Error(
        `Sandbox image "${image}" not found in Docker. Build it with: docker build -t ${image} -f sandbox/Dockerfile.sandbox sandbox`
      );
    }
  }

  /**
   * Ensures the per-workspace Docker named volume exists.
   * Docker automatically copies `/workspace` (owned by UID 1001) from the sandbox image
   * when initializing a new empty volume.
   */
  async ensureWorkspaceVolume(workspaceId) {
    const volumeName = this.getVolumeName(workspaceId);
    const inspect = await this.dockerRequest(
      'GET',
      `/volumes/${encodeURIComponent(volumeName)}`,
      null,
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (inspect.status === 200) {
      return volumeName;
    }

    const createRes = await this.dockerRequest(
      'POST',
      '/volumes/create',
      {
        Name: volumeName,
        Labels: {
          [CONTAINER_LABELS.MANAGED]: 'true',
          [CONTAINER_LABELS.SCOPE]: env.containerLabelScope,
          [CONTAINER_LABELS.WORKSPACE_ID]: String(workspaceId),
        },
      },
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (createRes.status < 200 || createRes.status >= 300) {
      const detail = createRes.data?.message || `HTTP ${createRes.status}`;
      throw new Error(`Failed to create Docker volume: ${detail}`);
    }
    return volumeName;
  }

  /**
   * Removes the per-workspace Docker named volume.
   */
  async removeVolume(workspaceId) {
    const volumeName = this.getVolumeName(workspaceId);
    try {
      await this.dockerRequest(
        'DELETE',
        `/volumes/${encodeURIComponent(volumeName)}?force=true`,
        null,
        { timeoutMs: env.dockerApiTimeoutMs }
      );
    } catch {
      // Ignore missing volume
    }
  }

  /**
   * Writes a single file or directory into `/workspace` inside the running container
   * as UID 1001 using an argument array and content piped over stdin (symlink-safe).
   */
  async writeNodeToContainer(workspaceId, node) {
    const record = this.activeEnvironments.get(String(workspaceId));
    if (!record) {
      throw new Error('No active Docker container for this workspace');
    }
    const rel = normalizeRelPath(node.path);
    if (!rel) return;

    const isDir = node.type === 'directory';
    const contentBuf = isDir ? Buffer.alloc(0) : Buffer.from(node.content ?? '', 'utf8');
    const res = await this._execStreamInternal(
      record.containerId,
      ['node', '-e', IN_CONTAINER_WRITE_FILE_SCRIPT, rel, isDir ? 'directory' : 'file'],
      { stdinBuffer: contentBuf, timeoutMs: env.dockerApiTimeoutMs }
    );
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Failed to write ${rel} inside container (exit ${res.exitCode})`);
    }
  }

  /**
   * Synchronizes multiple MongoDB FileNodes into `/workspace` inside the running container.
   */
  async syncFiles(workspaceId, files = []) {
    const sorted = [...files].sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return String(a.path).localeCompare(String(b.path));
    });
    for (const node of sorted) {
      await this.writeNodeToContainer(workspaceId, node);
    }
  }

  /**
   * Deletes a file or directory inside `/workspace` (symlink-safe).
   */
  async deletePathInContainer(workspaceId, rawPath) {
    const record = this.activeEnvironments.get(String(workspaceId));
    if (!record) return;
    const rel = normalizeRelPath(rawPath);
    if (!rel) return;

    const res = await this._execStreamInternal(
      record.containerId,
      ['node', '-e', IN_CONTAINER_DELETE_PATH_SCRIPT, rel],
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Failed to delete ${rel} inside container (exit ${res.exitCode})`);
    }
  }

  /**
   * Renames a file or directory inside `/workspace` (symlink-safe).
   */
  async renamePathInContainer(workspaceId, oldRawPath, newRawPath) {
    const record = this.activeEnvironments.get(String(workspaceId));
    if (!record) return;
    const oldRel = normalizeRelPath(oldRawPath);
    const newRel = normalizeRelPath(newRawPath);
    if (!oldRel || !newRel) throw new Error('Invalid rename path');

    const res = await this._execStreamInternal(
      record.containerId,
      ['node', '-e', IN_CONTAINER_RENAME_PATH_SCRIPT, oldRel, newRel],
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || `Failed to rename ${oldRel} inside container (exit ${res.exitCode})`);
    }
  }

  /**
   * Lists Docker containers matching managed labels strictly within `env.containerLabelScope`.
   * Pass `role: 'workspace'` or `role: 'run'` to isolate workspace vs. ephemeral run containers.
   */
  async listManagedContainers({ workspaceId, role, all = true } = {}) {
    const labelFilters = [
      `${CONTAINER_LABELS.MANAGED}=true`,
      `${CONTAINER_LABELS.SCOPE}=${env.containerLabelScope}`,
    ];
    if (workspaceId) {
      labelFilters.push(`${CONTAINER_LABELS.WORKSPACE_ID}=${workspaceId}`);
    }
    if (role) {
      labelFilters.push(`${CONTAINER_LABELS.ROLE}=${role}`);
    }
    const filters = encodeURIComponent(JSON.stringify({ label: labelFilters }));
    const res = await this.dockerRequest(
      'GET',
      `/containers/json?all=${all ? '1' : '0'}&filters=${filters}`,
      null,
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (res.status !== 200 || !Array.isArray(res.data)) {
      throw new Error(`Failed to list Docker containers (status ${res.status})`);
    }
    return res.data;
  }

  /**
   * Lists Docker volumes matching managed labels strictly within `env.containerLabelScope`.
   */
  async listManagedVolumes() {
    const filters = encodeURIComponent(
      JSON.stringify({
        label: [
          `${CONTAINER_LABELS.MANAGED}=true`,
          `${CONTAINER_LABELS.SCOPE}=${env.containerLabelScope}`,
        ],
      })
    );
    const res = await this.dockerRequest('GET', `/volumes?filters=${filters}`, null, {
      timeoutMs: env.dockerApiTimeoutMs,
    });
    if (res.status !== 200) {
      throw new Error(`Failed to list Docker volumes (status ${res.status})`);
    }
    return Array.isArray(res.data?.Volumes) ? res.data.Volumes : [];
  }

  /**
   * Force-stops and removes a container by ID, waiting until AutoRemove completes.
   */
  async removeContainerById(containerId) {
    try {
      await this.dockerRequest('POST', `/containers/${containerId}/stop?t=2`, null, {
        timeoutMs: env.dockerApiTimeoutMs,
      });
    } catch {
      // Proceed to forced delete
    }

    try {
      await this.dockerRequest('DELETE', `/containers/${containerId}?force=true`, null, {
        timeoutMs: env.dockerApiTimeoutMs,
      });
    } catch {
      // 404/409 means removal already completed or in progress
    }

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const check = await this.dockerRequest('GET', `/containers/${containerId}/json`, null, {
          timeoutMs: env.dockerApiTimeoutMs,
        });
        if (check.status === 404) return;
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  /**
   * Removes orphaned managed containers (and in test scope, volumes only if requested)
   * strictly within `env.containerLabelScope`. Never touches dev containers/volumes in test scope.
   */
  async cleanupOrphans({ includeVolumes = false } = {}) {
    await this.requireDocker();
    const containers = await this.listManagedContainers({ all: true });
    let removed = 0;
    for (const c of containers) {
      await this.removeContainerById(c.Id);
      removed += 1;
    }
    this.activeEnvironments.clear();

    if (includeVolumes) {
      const volumes = await this.listManagedVolumes();
      for (const v of volumes) {
        await this.dockerRequest(
          'DELETE',
          `/volumes/${encodeURIComponent(v.Name)}?force=true`,
          null,
          { timeoutMs: env.dockerApiTimeoutMs }
        ).catch(() => {});
      }
    }

    return removed;
  }

  startIdleReaper() {
    if (this._reaperTimer) return;
    const intervalMs = Math.max(5_000, Math.min(env.containerIdleTimeoutMs, 60_000));
    this._reaperTimer = setInterval(() => {
      this.reapIdleContainers().catch((err) => {
        console.error('[container-reaper] Failed:', err.message);
      });
    }, intervalMs);
    this._reaperTimer.unref?.();
  }

  stopIdleReaper() {
    if (this._reaperTimer) {
      clearInterval(this._reaperTimer);
      this._reaperTimer = null;
    }
  }

  /**
   * Acquires (or reuses) a dedicated hardened READ-ONLY LSP container for `(workspaceId, language)`.
   * Enforces:
   * - One container per `(workspaceId, language)`
   * - Server-wide cap (`env.maxLspContainers`)
   * - `/workspace` mounted read-only (`:ro`)
   * - Idle stop after `env.lspIdleTimeoutMs`
   */
  async acquireLspContainer(workspaceId, language) {
    const id = String(workspaceId);
    const normLang = language === 'typescript' || language === 'javascript' ? 'tsjs' : language;
    const key = `${id}:${normLang}`;

    const existing = this.activeLspContainers.get(key);
    if (existing) {
      existing.refCount += 1;
      existing.lastUsedAt = new Date().toISOString();
      return existing;
    }

    if (this.activeLspContainers.size >= env.maxLspContainers) {
      const err = new Error(
        `Server is busy: maximum concurrent language server containers (${env.maxLspContainers}) reached.`
      );
      err.status = 429;
      throw err;
    }

    await this.requireDocker();
    await this.ensureSandboxImage();
    const volumeName = await this.ensureWorkspaceVolume(id);

    const shortId = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12);
    const containerName = `cloudide-lsp-${env.containerLabelScope}-${normLang}-${shortId}-${Date.now()}`;
    const hostConfig = buildLspHostConfig(volumeName);
    const seccomp = loadSeccompProfile();
    if (!seccomp.valid) {
      throw new Error('Seccomp profile failed validation; refusing to start LSP container.');
    }

    const createRes = await this.dockerRequest(
      'POST',
      `/containers/create?name=${encodeURIComponent(containerName)}`,
      {
        Image: env.sandboxImage,
        Cmd: ['sh', '-c', 'tail -f /dev/null'],
        WorkingDir: '/workspace',
        User: SANDBOX_USER,
        Tty: false,
        NetworkDisabled: true,
        Env: [
          'HOME=/tmp',
          'NODE_ENV=sandbox',
          'PYTHONDONTWRITEBYTECODE=1',
          'PYTHONUNBUFFERED=1',
          'UV_USE_IO_URING=0',
          'TS_NODE_CACHE=0',
        ],
        Labels: {
          [CONTAINER_LABELS.MANAGED]: 'true',
          [CONTAINER_LABELS.SCOPE]: env.containerLabelScope,
          [CONTAINER_LABELS.WORKSPACE_ID]: id,
          [CONTAINER_LABELS.ROLE]: ROLE_LSP,
          [CONTAINER_LABELS.LSP_LANG]: normLang,
        },
        HostConfig: hostConfig,
      },
      { timeoutMs: env.dockerApiTimeoutMs }
    );

    if (createRes.status < 200 || createRes.status >= 300 || !createRes.data?.Id) {
      const detail = createRes.data?.message || `HTTP ${createRes.status}`;
      throw new Error(`Failed to create LSP container: ${detail}`);
    }

    const containerId = createRes.data.Id;
    const startRes = await this.dockerRequest(
      'POST',
      `/containers/${containerId}/start`,
      null,
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (startRes.status !== 204 && startRes.status !== 304) {
      await this.removeContainerById(containerId);
      throw new Error(`Failed to start LSP container: HTTP ${startRes.status}`);
    }

    const record = {
      containerId,
      workspaceId: id,
      language: normLang,
      key,
      refCount: 1,
      lastUsedAt: new Date().toISOString(),
    };
    this.activeLspContainers.set(key, record);
    return record;
  }

  /**
   * Releases a reference to an LSP container and stops/removes it when refCount reaches 0.
   */
  async releaseLspContainer(key) {
    const record = this.activeLspContainers.get(key);
    if (!record) return;
    record.refCount -= 1;
    record.lastUsedAt = new Date().toISOString();
    if (record.refCount <= 0) {
      this.activeLspContainers.delete(key);
      await this.removeContainerById(record.containerId).catch(() => {});
    }
  }

  /**
   * Reads real memory usage from Docker's stats API for a running container.
   */
  async getContainerMemoryStats(containerId) {
    const res = await this.dockerRequest(
      'GET',
      `/containers/${containerId}/stats?stream=false`,
      null,
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (res.status !== 200 || !res.data?.memory_stats) {
      return null;
    }
    const usage = res.data.memory_stats.usage || 0;
    const limit = res.data.memory_stats.limit || 0;
    return {
      usageBytes: usage,
      usageMb: Number((usage / (1024 * 1024)).toFixed(2)),
      limitMb: Number((limit / (1024 * 1024)).toFixed(2)),
    };
  }

  /**
   * Opens a hijacked bidirectional Docker exec stream (for real LSP stdio).
   */
  async openExecStdioStream(containerId, cmdArray, { onStdout, onStderr, onClose, onError }) {
    const createRes = await this.dockerRequest(
      'POST',
      `/containers/${containerId}/exec`,
      {
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        User: SANDBOX_USER,
        WorkingDir: '/workspace',
        Env: [
          'HOME=/tmp',
          'NODE_ENV=sandbox',
          'PYTHONDONTWRITEBYTECODE=1',
          'PYTHONUNBUFFERED=1',
          'UV_USE_IO_URING=0',
        ],
        Cmd: cmdArray,
      },
      { timeoutMs: env.dockerApiTimeoutMs }
    );

    if (createRes.status < 200 || createRes.status >= 300 || !createRes.data?.Id) {
      const detail = createRes.data?.message || `HTTP ${createRes.status}`;
      throw new Error(`Failed to create LSP exec instance: ${detail}`);
    }

    const execId = createRes.data.Id;
    const payload = JSON.stringify({ Detach: false, Tty: false });

    return new Promise((resolve, reject) => {
      const reqOptions = this._buildRequestOptions(
        'POST',
        `/exec/${execId}/start`,
        {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Connection: 'Upgrade',
          Upgrade: 'tcp',
        },
        0
      );
      const req = http.request(reqOptions);
      let resolved = false;

      const parser = createDockerStreamParser({
        onStdout: (chunk) => onStdout?.(chunk),
        onStderr: (chunk) => onStderr?.(chunk),
      });

      req.on('upgrade', (_res, socket, head) => {
        if (head && head.length > 0) {
          try {
            parser.push(head);
          } catch (e) {
            onError?.(e);
          }
        }
        socket.on('data', (chunk) => {
          try {
            parser.push(chunk);
          } catch (e) {
            onError?.(e);
          }
        });
        socket.on('end', () => onClose?.());
        socket.on('close', () => onClose?.());
        socket.on('error', (err) => onError?.(err));

        resolved = true;
        resolve({
          execId,
          write(buf) {
            if (!socket.destroyed) socket.write(buf);
          },
          destroy() {
            if (!socket.destroyed) socket.destroy();
          },
        });
      });

      req.on('error', (err) => {
        if (!resolved) reject(err);
        else onError?.(err);
      });

      req.write(payload);
      req.end();
    });
  }

  /**
   * Reaps idle containers EXCEPT any workspace with an active terminal session.
   * Also reaps idle LSP containers.
   */
  async reapIdleContainers(maxIdleMs = env.containerIdleTimeoutMs) {
    const now = Date.now();
    let reaped = 0;
    for (const [workspaceId, record] of this.activeEnvironments.entries()) {
      if (this.getActiveTerminalCount(workspaceId) > 0) {
        continue;
      }
      const lastUsed = new Date(record.lastUsedAt || record.createdAt).getTime();
      if (now - lastUsed >= maxIdleMs) {
        await this.stopEnvironment(workspaceId);
        reaped += 1;
      }
    }
    for (const [key, record] of this.activeLspContainers.entries()) {
      const lastUsed = new Date(record.lastUsedAt || now).getTime();
      if (now - lastUsed >= env.lspIdleTimeoutMs) {
        this.activeLspContainers.delete(key);
        await this.removeContainerById(record.containerId).catch(() => {});
        reaped += 1;
      }
    }
    return reaped;
  }

  /**
   * Spawns (or reuses) exactly one hardened Docker container with a per-workspace named volume.
   * Syncs provided files from MongoDB into `/workspace` via `docker exec` (no host bind mount).
   */
  async spawnEnvironment(workspaceId, template, files = [], options = {}) {
    const id = String(workspaceId);
    const inflight = this.pendingSpawns.get(id);
    if (inflight) {
      return inflight;
    }

    const promise = this._spawnEnvironmentInternal(id, template, files, options).finally(() => {
      this.pendingSpawns.delete(id);
    });
    this.pendingSpawns.set(id, promise);
    return promise;
  }

  async _enforceUserContainerLimit(ownerId, targetWorkspaceId) {
    if (!ownerId) return;
    const limit = env.maxContainersPerUser;
    if (!Number.isFinite(limit) || limit <= 0) return;

    const owned = [];
    for (const [wsId, rec] of this.activeEnvironments.entries()) {
      if (wsId === targetWorkspaceId) continue;
      if (rec.ownerId === String(ownerId)) {
        owned.push({ wsId, lastUsedAt: new Date(rec.lastUsedAt || 0).getTime() });
      }
    }

    if (owned.length < limit) return;

    // Evict the oldest IDLE container owned by this user; never stop an active one
    owned.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const candidate of owned) {
      const hasTerminal = this.getActiveTerminalCount(candidate.wsId) > 0;
      const hasRun = (this.activeRunCounts.get(candidate.wsId) || 0) > 0;
      if (!hasTerminal && !hasRun) {
        await this.stopEnvironment(candidate.wsId);
        return;
      }
    }

    const err = new Error(
      `All ${limit} of your container slots are currently active. Close a terminal or wait for an active run to finish.`
    );
    err.status = 429;
    throw err;
  }

  async _spawnEnvironmentInternal(workspaceId, template, files, options = {}) {
    const ownerId = options.ownerId ? String(options.ownerId) : null;
    await this.requireDocker();
    await this.ensureSandboxImage();
    const volumeName = await this.ensureWorkspaceVolume(workspaceId);

    // Check existing WORKSPACE containers only (never pick a run container)
    const existingContainers = await this.listManagedContainers({
      workspaceId,
      role: ROLE_WORKSPACE,
      all: true,
    });
    let reusable = null;
    for (const c of existingContainers) {
      if (c.State === 'running' && !reusable) {
        reusable = c;
      } else {
        await this.removeContainerById(c.Id);
      }
    }

    if (reusable) {
      const existingRecord = this.activeEnvironments.get(workspaceId);
      const now = new Date().toISOString();
      const record = existingRecord
        ? {
            ...existingRecord,
            ownerId: ownerId || existingRecord.ownerId || null,
            containerId: reusable.Id,
            volumeName,
            lastUsedAt: now,
          }
        : {
            containerId: reusable.Id,
            volumeName,
            mode: 'docker',
            workspaceId,
            ownerId,
            scope: env.containerLabelScope,
            image: env.sandboxImage,
            createdAt: now,
            lastUsedAt: now,
          };
      this.activeEnvironments.set(workspaceId, record);
      if (files && files.length > 0) {
        await this.syncFiles(workspaceId, files);
      }
      return record;
    }

    await this._enforceUserContainerLimit(ownerId, workspaceId);

    const limits = template?.resourceLimits || {};
    const shortId = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12);
    const containerName = `cloudide-${env.containerLabelScope}-${shortId}-${Date.now()}`;
    const hostConfig = buildHardenedHostConfig(volumeName, limits);
    const seccomp = loadSeccompProfile();
    if (!seccomp.valid) {
      throw new Error('Seccomp profile failed validation; refusing to start container.');
    }

    const createRes = await this.dockerRequest(
      'POST',
      `/containers/create?name=${encodeURIComponent(containerName)}`,
      {
        Image: env.sandboxImage,
        Cmd: ['sh', '-c', 'tail -f /dev/null'],
        WorkingDir: '/workspace',
        User: SANDBOX_USER,
        NetworkDisabled: limits.networkDisabled !== false,
        Env: [
          'HOME=/workspace',
          'NODE_ENV=sandbox',
          'PYTHONDONTWRITEBYTECODE=1',
          'PYTHONUNBUFFERED=1',
          'UV_USE_IO_URING=0',
        ],
        Labels: {
          [CONTAINER_LABELS.MANAGED]: 'true',
          [CONTAINER_LABELS.SCOPE]: env.containerLabelScope,
          [CONTAINER_LABELS.WORKSPACE_ID]: workspaceId,
          [CONTAINER_LABELS.ROLE]: ROLE_WORKSPACE,
        },
        HostConfig: hostConfig,
      },
      { timeoutMs: env.dockerApiTimeoutMs }
    );

    if (createRes.status < 200 || createRes.status >= 300 || !createRes.data?.Id) {
      const detail = createRes.data?.message || `HTTP ${createRes.status}`;
      throw new Error(`Failed to create Docker container: ${detail}`);
    }

    const containerId = createRes.data.Id;
    const startRes = await this.dockerRequest(
      'POST',
      `/containers/${containerId}/start`,
      null,
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (startRes.status !== 204 && startRes.status !== 304) {
      await this.removeContainerById(containerId);
      const detail = startRes.data?.message || `HTTP ${startRes.status}`;
      throw new Error(`Failed to start Docker container: ${detail}`);
    }

    const now = new Date().toISOString();
    const record = {
      containerId,
      volumeName,
      mode: 'docker',
      workspaceId,
      ownerId,
      scope: env.containerLabelScope,
      image: env.sandboxImage,
      securityPolicy: {
        memoryMb: Math.round(hostConfig.Memory / (1024 * 1024)),
        cpuQuota: hostConfig.CpuQuota,
        pidsLimit: hostConfig.PidsLimit,
        networkMode: hostConfig.NetworkMode,
        readonlyRootfs: hostConfig.ReadonlyRootfs,
        capDrop: hostConfig.CapDrop,
        seccompLoaded: seccomp.valid,
      },
      createdAt: now,
      lastUsedAt: now,
    };

    this.activeEnvironments.set(workspaceId, record);

    if (files && files.length > 0) {
      await this.syncFiles(workspaceId, files);
    }

    return record;
  }

  /**
   * Restarts the workspace container attached to the same Docker named volume.
   * Useful to recover cleanly after heavy Terminal resource abuse (e.g. fork/memory bomb).
   */
  async restartEnvironment(workspaceId, template, files = [], options = {}) {
    await this.stopEnvironment(workspaceId);
    return this.spawnEnvironment(workspaceId, template, files, options);
  }

  /**
   * Returns total regular-file bytes currently stored in `/workspace` (soft check, skips symlinks).
   */
  async getWorkspaceVolumeUsageBytes(workspaceId) {
    const record = this.activeEnvironments.get(String(workspaceId));
    if (!record) {
      throw new Error('No active Docker container for this workspace');
    }
    const res = await this._execStreamInternal(
      record.containerId,
      ['node', '-e', IN_CONTAINER_WORKSPACE_USAGE_SCRIPT],
      { timeoutMs: env.dockerApiTimeoutMs }
    );
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || 'Failed to measure workspace disk usage');
    }
    const bytes = Number.parseInt(res.stdout.trim(), 10);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  }

  /**
   * Enforces the soft workspace size limit (`env.maxWorkspaceBytes`).
   * Throws HTTP 413 with a clear message if exceeded.
   */
  async assertWorkspaceSizeWithinLimit(workspaceId, additionalBytes = 0) {
    const currentBytes = await this.getWorkspaceVolumeUsageBytes(workspaceId);
    if (currentBytes + additionalBytes > env.maxWorkspaceBytes) {
      const limitMb = Math.round(env.maxWorkspaceBytes / (1024 * 1024));
      const usedMb = (currentBytes / (1024 * 1024)).toFixed(1);
      const err = new Error(
        `Workspace size limit exceeded (${usedMb} MB used of ${limitMb} MB soft limit). Delete files to free space before saving or running.`
      );
      err.status = 413;
      throw err;
    }
    return currentBytes;
  }

  _acquireRunSlot(workspaceId) {
    const id = String(workspaceId);
    const wsRuns = this.activeRunCounts.get(id) || 0;
    if (this.totalActiveRuns >= env.maxTotalRuns) {
      const err = new Error(
        `Server is busy: maximum concurrent runs (${env.maxTotalRuns}) reached. Please try again shortly.`
      );
      err.status = 429;
      throw err;
    }
    if (wsRuns >= env.maxRunsPerWorkspace) {
      const err = new Error(
        `Workspace is busy: maximum concurrent runs (${env.maxRunsPerWorkspace}) reached. Please wait for an active run to finish.`
      );
      err.status = 429;
      throw err;
    }
    this.activeRunCounts.set(id, wsRuns + 1);
    this.totalActiveRuns += 1;
  }

  _releaseRunSlot(workspaceId) {
    const id = String(workspaceId);
    const next = (this.activeRunCounts.get(id) || 1) - 1;
    if (next <= 0) this.activeRunCounts.delete(id);
    else this.activeRunCounts.set(id, next);
    this.totalActiveRuns = Math.max(0, this.totalActiveRuns - 1);
  }

  /**
   * Executes a Run inside a brand-new, one-off ephemeral Docker container sharing the
   * workspace's named volume, with identical hardening (`Init: true`, non-root, CapDrop ALL,
   * no network, read-only rootfs, seccomp, memory/CPU/PID limits).
   *
   * Destroying the container on completion/timeout/output-limit guarantees NO process
   * (not even a detached child with an empty environment `env: {}`) can survive.
   */
  async runInEphemeralContainer(workspaceId, template, cmdArray, options = {}) {
    const id = String(workspaceId);
    if (!Array.isArray(cmdArray) || cmdArray.length === 0) {
      throw new Error('Command must be a non-empty argument array');
    }

    this._acquireRunSlot(id);
    let containerId = null;

    try {
      await this.requireDocker();
      await this.ensureSandboxImage();
      const volumeName = await this.ensureWorkspaceVolume(id);

      const timeoutMs = options.timeoutMs || env.dockerExecTimeoutMs;
      const maxOutputBytes = options.maxOutputBytes ?? env.maxRunOutputBytes;
      const limits = template?.resourceLimits || {};
      const hostConfig = options.hostConfigOverride
        ? { ...options.hostConfigOverride, AutoRemove: false }
        : { ...buildHardenedHostConfig(volumeName, limits), AutoRemove: false };
      const seccomp = loadSeccompProfile();
      if (!seccomp.valid) {
        throw new Error('Seccomp profile failed validation; refusing to start run container.');
      }

      const shortId = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12);
      const runTag = crypto.randomUUID().slice(0, 8);
      const containerName = `cloudide-run-${env.containerLabelScope}-${shortId}-${Date.now()}-${runTag}`;

      const startupStart = Date.now();
      const createRes = await this.dockerRequest(
        'POST',
        `/containers/create?name=${encodeURIComponent(containerName)}`,
        {
          Image: env.sandboxImage,
          Cmd: cmdArray,
          WorkingDir: '/workspace',
          User: SANDBOX_USER,
          Tty: false,
          AttachStdout: true,
          AttachStderr: true,
          NetworkDisabled: limits.networkDisabled !== false,
          Env: [
            'HOME=/workspace',
            'NODE_ENV=sandbox',
            'PYTHONDONTWRITEBYTECODE=1',
            'PYTHONUNBUFFERED=1',
            'UV_USE_IO_URING=0',
          ],
          Labels: {
            [CONTAINER_LABELS.MANAGED]: 'true',
            [CONTAINER_LABELS.SCOPE]: env.containerLabelScope,
            [CONTAINER_LABELS.WORKSPACE_ID]: id,
            [CONTAINER_LABELS.ROLE]: ROLE_RUN,
          },
          HostConfig: hostConfig,
        },
        { timeoutMs: env.dockerApiTimeoutMs }
      );

      if (createRes.status < 200 || createRes.status >= 300 || !createRes.data?.Id) {
        const detail = createRes.data?.message || `HTTP ${createRes.status}`;
        throw new Error(`Failed to create ephemeral run container: ${detail}`);
      }
      containerId = createRes.data.Id;

      let stdoutTotal = '';
      let stderrTotal = '';
      let totalBytes = 0;
      let timedOut = false;
      let outputLimitExceeded = false;
      let stopping = false;
      let settled = false;
      let activeSocket = null;
      let timer = null;
      let containerStartupMs = 0;
      const runStart = Date.now();

      const stopAndDestroy = async (reason) => {
        if (stopping) return;
        stopping = true;
        if (reason === 'timeout') timedOut = true;
        if (reason === 'output_limit') outputLimitExceeded = true;
        if (activeSocket && !activeSocket.destroyed) activeSocket.destroy();
        await this.removeContainerById(containerId).catch(() => {});
      };

      await new Promise((resolve, reject) => {
        const reqOptions = this._buildRequestOptions(
          'POST',
          `/containers/${containerId}/attach?stream=1&stdout=1&stderr=1`,
          {
            Connection: 'Upgrade',
            Upgrade: 'tcp',
          },
          0
        );
        const req = http.request(reqOptions);

        const finish = (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };

        const parser = createDockerStreamParser({
          onStdout: (chunk) => {
            if (stopping || timedOut || outputLimitExceeded) return;
            totalBytes += chunk.length;
            if (maxOutputBytes !== null && totalBytes > maxOutputBytes) {
              stopAndDestroy('output_limit').finally(() => finish());
              return;
            }
            const text = chunk.toString('utf8');
            stdoutTotal += text;
            options.onStdout?.(text);
          },
          onStderr: (chunk) => {
            if (stopping || timedOut || outputLimitExceeded) return;
            totalBytes += chunk.length;
            if (maxOutputBytes !== null && totalBytes > maxOutputBytes) {
              stopAndDestroy('output_limit').finally(() => finish());
              return;
            }
            const text = chunk.toString('utf8');
            stderrTotal += text;
            options.onStderr?.(text);
          },
        });

        req.on('upgrade', async (_res, socket, head) => {
          activeSocket = socket;
          if (head && head.length > 0) {
            try {
              parser.push(head);
            } catch (e) {
              socket.destroy();
              finish(e);
              return;
            }
          }

          socket.on('data', (chunk) => {
            try {
              parser.push(chunk);
            } catch (e) {
              socket.destroy();
              finish(e);
            }
          });
          socket.on('end', () => {
            if (!stopping) finish();
          });
          socket.on('close', () => {
            if (!stopping) finish();
          });
          socket.on('error', (err) => {
            if (stopping) return;
            if (timedOut || outputLimitExceeded) finish();
            else finish(err);
          });

          try {
            const startRes = await this.dockerRequest(
              'POST',
              `/containers/${containerId}/start`,
              null,
              { timeoutMs: env.dockerApiTimeoutMs }
            );
            if (startRes.status !== 204 && startRes.status !== 304) {
              throw new Error(`Failed to start run container: HTTP ${startRes.status}`);
            }
            containerStartupMs = Date.now() - startupStart;
            timer = setTimeout(() => {
              stopAndDestroy('timeout').finally(() => finish());
            }, timeoutMs);
          } catch (err) {
            socket.destroy();
            finish(err);
          }
        });

        req.on('error', (err) => {
          if (stopping || timedOut || outputLimitExceeded) finish();
          else finish(err);
        });

        req.end();
      });

      let exitCode = timedOut ? 124 : outputLimitExceeded ? 137 : 0;
      let oomKilled = false;

      if (!timedOut && !outputLimitExceeded) {
        // Inspect before AutoRemove deletes it (or use /wait if still running)
        try {
          const inspect = await this.dockerRequest(
            'GET',
            `/containers/${containerId}/json`,
            null,
            { timeoutMs: env.dockerApiTimeoutMs }
          );
          if (inspect.status === 200 && inspect.data?.State) {
            oomKilled = Boolean(inspect.data.State.OOMKilled);
            exitCode = inspect.data.State.ExitCode ?? 0;
          }
        } catch {
          // Container may already have been auto-removed after exit
        }
      }

      return {
        exitCode,
        stdout: stdoutTotal,
        stderr: stderrTotal,
        durationMs: Date.now() - runStart,
        containerStartupMs,
        timedOut,
        outputLimitExceeded,
        oomKilled,
        mode: 'docker',
      };
    } finally {
      if (containerId) {
        await this.removeContainerById(containerId).catch(() => {});
      }
      this._releaseRunSlot(id);
    }
  }

  /**
   * Executes an argument array strictly inside the workspace's active Docker container
   * with incremental stdout/stderr streaming, timeout, output cap, and full descendant kill
   * via `CLOUDIDE_RUN_ID`.
   */
  async execStream(workspaceId, cmdArray, options = {}) {
    const id = String(workspaceId);
    const envRecord = this.activeEnvironments.get(id);
    if (!envRecord) {
      throw new Error('No active Docker container for this workspace');
    }
    if (!Array.isArray(cmdArray) || cmdArray.length === 0) {
      throw new Error('Command must be a non-empty argument array');
    }

    envRecord.lastUsedAt = new Date().toISOString();
    const runId = crypto.randomUUID();
    const timeoutMs = options.timeoutMs || env.dockerExecTimeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? env.maxRunOutputBytes;

    return this._execStreamInternal(envRecord.containerId, cmdArray, {
      envVars: [`CLOUDIDE_RUN_ID=${runId}`],
      marker: { key: 'CLOUDIDE_RUN_ID', value: runId },
      timeoutMs,
      maxOutputBytes,
      onStdout: options.onStdout,
      onStderr: options.onStderr,
    });
  }

  /**
   * Convenience wrapper running a shell command string inside the container (never on host).
   */
  async execCommand(workspaceId, command, options = {}) {
    return this.execStream(workspaceId, ['sh', '-c', command], options);
  }

  /**
   * Stops and removes the Docker container for a workspace.
   */
  async stopEnvironment(workspaceId) {
    const id = String(workspaceId);
    const envRecord = this.activeEnvironments.get(id);
    if (!envRecord) {
      const existing = await this.listManagedContainers({
        workspaceId: id,
        role: ROLE_WORKSPACE,
        all: true,
      }).catch(() => []);
      if (existing.length === 0) return false;
      for (const c of existing) {
        await this.removeContainerById(c.Id);
      }
      return true;
    }

    await this.removeContainerById(envRecord.containerId);
    this.activeEnvironments.delete(id);
    return true;
  }

  /**
   * Returns active container status metadata safe to send to clients (no host paths).
   */
  getEnvironment(workspaceId) {
    const record = this.activeEnvironments.get(String(workspaceId));
    if (!record) return null;
    return {
      containerId: record.containerId,
      volumeName: record.volumeName,
      mode: record.mode,
      image: record.image,
      securityPolicy: record.securityPolicy,
      activeTerminals: this.getActiveTerminalCount(workspaceId),
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
    };
  }

  /**
   * Stops the idle reaper and cleans up all active containers in this scope.
   */
  async cleanupAll() {
    this.stopIdleReaper();
    const ids = Array.from(this.activeEnvironments.keys());
    const lspKeys = Array.from(this.activeLspContainers.keys());
    await Promise.all([
      ...ids.map((id) => this.stopEnvironment(id)),
      ...lspKeys.map((k) => {
        const rec = this.activeLspContainers.get(k);
        this.activeLspContainers.delete(k);
        return rec ? this.removeContainerById(rec.containerId).catch(() => {}) : Promise.resolve();
      }),
    ]);
  }
}

export const containerManager = new ContainerManager();
