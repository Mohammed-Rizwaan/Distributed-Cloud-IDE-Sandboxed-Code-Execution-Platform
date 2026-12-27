import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env.js';
import {
  buildHardenedHostConfig,
  inspectCommandSafety,
  loadSeccompProfile,
} from './sandboxPolicy.js';

export const CONTAINER_LABELS = {
  MANAGED: 'cloudide.managed',
  SCOPE: 'cloudide.scope',
  WORKSPACE_ID: 'cloudide.workspaceId',
};

/**
 * Demultiplexes Docker's raw stream format (when Tty: false).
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
  let offset = 0;

  while (offset + 8 <= buffer.length) {
    const streamType = buffer[offset];
    const isPaddingZero =
      buffer[offset + 1] === 0 && buffer[offset + 2] === 0 && buffer[offset + 3] === 0;
    const payloadSize = buffer.readUInt32BE(offset + 4);

    if ((streamType !== 0 && streamType !== 1 && streamType !== 2) || !isPaddingZero) {
      throw new Error('Invalid Docker multiplexed stream header');
    }
    if (offset + 8 + payloadSize > buffer.length) {
      break;
    }

    const payload = buffer.subarray(offset + 8, offset + 8 + payloadSize);
    if (streamType === 1) {
      stdoutChunks.push(payload);
    } else if (streamType === 2) {
      stderrChunks.push(payload);
    }
    offset += 8 + payloadSize;
  }

  return {
    stdout: Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: Buffer.concat(stderrChunks).toString('utf8'),
  };
}

/**
 * Docker-only Ephemeral Container Lifecycle Manager.
 *
 * - Requires a reachable Docker Engine daemon; never falls back to host execution.
 * - Enforces one labeled container per workspace (`cloudide.managed=true`,
 *   `cloudide.scope=<scope>`, `cloudide.workspaceId=<id>`).
 * - Cleans up orphaned containers scoped strictly to `env.containerLabelScope`.
 * - Reaps idle containers after `env.containerIdleTimeoutMs`.
 * - Keeps all hardened container settings (non-root, CapDrop ALL, no network,
 *   read-only rootfs, seccomp, memory/CPU/PID limits).
 */
export class ContainerManager {
  constructor() {
    /** @type {Map<string, object>} */
    this.activeEnvironments = new Map();
    /** @type {Map<string, Promise<object>>} */
    this.pendingSpawns = new Map();
    this._reaperTimer = null;
  }

  /**
   * Sends an HTTP request to the Docker Engine API with an explicit timeout.
   *
   * @param {string} method
   * @param {string} apiPath
   * @param {object|null} [body=null]
   * @param {{ timeoutMs?: number, rawBuffer?: boolean }} [options={}]
   * @returns {Promise<{ status: number, data: any, headers: object }>}
   */
  dockerRequest(method, apiPath, body = null, options = {}) {
    const timeoutMs = options.timeoutMs ?? env.dockerApiTimeoutMs;
    const rawBuffer = options.rawBuffer === true;

    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const reqOptions = {
        method,
        path: apiPath,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: timeoutMs,
      };

      if (env.dockerHost.startsWith('tcp://') || env.dockerHost.startsWith('http://')) {
        const url = new URL(env.dockerHost.replace(/^tcp:\/\//, 'http://'));
        reqOptions.hostname = url.hostname;
        reqOptions.port = Number(url.port || 2375);
      } else {
        reqOptions.socketPath = env.dockerHost.replace(/^unix:\/\//, '');
      }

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
        req.destroy(new Error(`Docker Engine API request timed out after ${timeoutMs}ms (${method} ${apiPath})`));
      });
      req.on('error', reject);

      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * Checks whether the Docker Engine daemon is reachable right now.
   *
   * @returns {Promise<boolean>}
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
   *
   * @returns {Promise<void>}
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
   *
   * @returns {Promise<void>}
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
   * Resolves and ensures the host-side bind-mount directory for a workspace.
   *
   * @param {string} workspaceId
   * @returns {Promise<string>}
   */
  async ensureWorkspaceDir(workspaceId) {
    const safeId = String(workspaceId).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('Invalid workspaceId');
    const base = path.resolve(env.sandboxBaseDir);
    const dir = path.resolve(base, safeId);
    if (!dir.startsWith(base + path.sep)) {
      throw new Error('Workspace directory escape attempt blocked');
    }
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  /**
   * Synchronizes virtual file tree nodes onto the workspace bind-mount directory.
   *
   * @param {string} workspaceId
   * @param {Array<{ path: string, type: string, content?: string }>} files
   * @returns {Promise<string>}
   */
  async syncFiles(workspaceId, files) {
    const baseDir = await this.ensureWorkspaceDir(workspaceId);
    for (const node of files) {
      const rel = String(node.path || '').replace(/^\/+/, '');
      if (!rel) continue;
      const target = path.resolve(baseDir, rel);
      if (!target.startsWith(baseDir + path.sep) && target !== baseDir) {
        throw new Error(`Blocked unsafe path sync: ${node.path}`);
      }
      if (node.type === 'directory') {
        await fs.mkdir(target, { recursive: true });
      } else {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, node.content ?? '', 'utf8');
      }
    }
    return baseDir;
  }

  /**
   * Finds Docker containers matching labels within the current scope.
   *
   * @param {{ workspaceId?: string, all?: boolean }} [opts={}]
   * @returns {Promise<Array>}
   */
  async listManagedContainers({ workspaceId, all = true } = {}) {
    const labelFilters = [
      `${CONTAINER_LABELS.MANAGED}=true`,
      `${CONTAINER_LABELS.SCOPE}=${env.containerLabelScope}`,
    ];
    if (workspaceId) {
      labelFilters.push(`${CONTAINER_LABELS.WORKSPACE_ID}=${workspaceId}`);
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
   * Force-stops and removes a container by ID (ignores 404 when AutoRemove already deleted it).
   *
   * @param {string} containerId
   * @returns {Promise<void>}
   */
  async removeContainerById(containerId) {
    try {
      const stopRes = await this.dockerRequest(
        'POST',
        `/containers/${containerId}/stop?t=2`,
        null,
        { timeoutMs: env.dockerApiTimeoutMs }
      );
      if (stopRes.status !== 204 && stopRes.status !== 304 && stopRes.status !== 404) {
        // Proceed to forced delete below
      }
    } catch {
      // Proceed to forced delete below
    }

    try {
      await this.dockerRequest(
        'DELETE',
        `/containers/${containerId}?force=true`,
        null,
        { timeoutMs: env.dockerApiTimeoutMs }
      );
    } catch {
      // 404/409 means removal already completed or is in progress (AutoRemove)
    }

    // With AutoRemove: true, Docker may take a moment to finish tearing down the container.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const check = await this.dockerRequest(
          'GET',
          `/containers/${containerId}/json`,
          null,
          { timeoutMs: env.dockerApiTimeoutMs }
        );
        if (check.status === 404) return;
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  /**
   * Removes orphaned managed containers strictly within `env.containerLabelScope`.
   * Never touches containers belonging to other scopes.
   *
   * @returns {Promise<number>} Number of containers removed
   */
  async cleanupOrphans() {
    await this.requireDocker();
    const containers = await this.listManagedContainers({ all: true });
    let removed = 0;
    for (const c of containers) {
      await this.removeContainerById(c.Id);
      removed += 1;
    }
    this.activeEnvironments.clear();
    return removed;
  }

  /**
   * Starts the periodic idle-container reaper.
   */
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

  /**
   * Stops the idle-container reaper timer.
   */
  stopIdleReaper() {
    if (this._reaperTimer) {
      clearInterval(this._reaperTimer);
      this._reaperTimer = null;
    }
  }

  /**
   * Stops and removes any active containers idle longer than `maxIdleMs`.
   *
   * @param {number} [maxIdleMs]
   * @returns {Promise<number>}
   */
  async reapIdleContainers(maxIdleMs = env.containerIdleTimeoutMs) {
    const now = Date.now();
    let reaped = 0;
    for (const [workspaceId, record] of this.activeEnvironments.entries()) {
      const lastUsed = new Date(record.lastUsedAt || record.createdAt).getTime();
      if (now - lastUsed >= maxIdleMs) {
        await this.stopEnvironment(workspaceId);
        reaped += 1;
      }
    }
    return reaped;
  }

  /**
   * Spawns (or reuses) exactly one hardened Docker container for a workspace.
   * Fails clearly if Docker or the sandbox image is unavailable.
   *
   * @param {string} workspaceId
   * @param {object} template
   * @param {Array} [files=[]]
   * @returns {Promise<object>}
   */
  async spawnEnvironment(workspaceId, template, files = []) {
    const id = String(workspaceId);
    const inflight = this.pendingSpawns.get(id);
    if (inflight) {
      return inflight;
    }

    const promise = this._spawnEnvironmentInternal(id, template, files).finally(() => {
      this.pendingSpawns.delete(id);
    });
    this.pendingSpawns.set(id, promise);
    return promise;
  }

  async _spawnEnvironmentInternal(workspaceId, template, files) {
    await this.requireDocker();
    await this.ensureSandboxImage();
    const workspaceDir = await this.syncFiles(workspaceId, files);

    // Check existing containers for this workspace + scope to enforce 1 container per workspace
    const existingContainers = await this.listManagedContainers({ workspaceId, all: true });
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
        ? { ...existingRecord, containerId: reusable.Id, lastUsedAt: now }
        : {
            containerId: reusable.Id,
            mode: 'docker',
            workspaceId,
            scope: env.containerLabelScope,
            image: env.sandboxImage,
            createdAt: now,
            lastUsedAt: now,
          };
      this.activeEnvironments.set(workspaceId, record);
      return record;
    }

    const limits = template?.resourceLimits || {};
    const shortId = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12);
    const containerName = `cloudide-${env.containerLabelScope}-${shortId}-${Date.now()}`;
    const hostConfig = buildHardenedHostConfig(workspaceDir, limits);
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
        User: '1001:1001',
        NetworkDisabled: limits.networkDisabled !== false,
        Env: ['HOME=/workspace', 'NODE_ENV=sandbox', 'PYTHONDONTWRITEBYTECODE=1'],
        Labels: {
          [CONTAINER_LABELS.MANAGED]: 'true',
          [CONTAINER_LABELS.SCOPE]: env.containerLabelScope,
          [CONTAINER_LABELS.WORKSPACE_ID]: workspaceId,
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
      mode: 'docker',
      workspaceId,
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
    return record;
  }

  /**
   * Executes a command strictly inside the workspace's active Docker container.
   * Uses `Tty: false` and properly demultiplexes stdout/stderr frames.
   * Never executes on the host.
   *
   * @param {string} workspaceId
   * @param {string} command
   * @param {{ timeoutMs?: number }} [options={}]
   * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, durationMs: number, timedOut: boolean, mode: 'docker' }>}
   */
  async execCommand(workspaceId, command, options = {}) {
    const id = String(workspaceId);
    const envRecord = this.activeEnvironments.get(id);
    if (!envRecord) {
      throw new Error('No active Docker container for this workspace');
    }

    const timeoutMs = options.timeoutMs || env.dockerExecTimeoutMs;
    const started = Date.now();
    envRecord.lastUsedAt = new Date().toISOString();

    const safety = inspectCommandSafety(command);
    if (!safety.safe) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Blocked by sandbox security policy: ${safety.violations.join(', ')}`,
        durationMs: Date.now() - started,
        timedOut: false,
        blocked: true,
        mode: 'docker',
      };
    }

    const execCreate = await this.dockerRequest(
      'POST',
      `/containers/${envRecord.containerId}/exec`,
      {
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: ['sh', '-c', command],
        WorkingDir: '/workspace',
      },
      { timeoutMs: env.dockerApiTimeoutMs }
    );

    if (execCreate.status < 200 || execCreate.status >= 300 || !execCreate.data?.Id) {
      const detail = execCreate.data?.message || `HTTP ${execCreate.status}`;
      throw new Error(`Failed to create container exec instance: ${detail}`);
    }

    const execId = execCreate.data.Id;
    let execStart;
    try {
      execStart = await this.dockerRequest(
        'POST',
        `/exec/${execId}/start`,
        { Detach: false, Tty: false },
        { timeoutMs, rawBuffer: true }
      );
    } catch (err) {
      if (/timed out/i.test(err.message)) {
        return {
          exitCode: 124,
          stdout: '',
          stderr: `Execution timed out after ${timeoutMs}ms`,
          durationMs: Date.now() - started,
          timedOut: true,
          mode: 'docker',
        };
      }
      throw err;
    }

    const { stdout, stderr } = demuxDockerStream(execStart.data);
    const inspect = await this.dockerRequest('GET', `/exec/${execId}/json`, null, {
      timeoutMs: env.dockerApiTimeoutMs,
    });

    return {
      exitCode: inspect.data?.ExitCode ?? 0,
      stdout,
      stderr,
      durationMs: Date.now() - started,
      timedOut: false,
      mode: 'docker',
    };
  }

  /**
   * Stops and removes the Docker container for a workspace.
   *
   * @param {string} workspaceId
   * @returns {Promise<boolean>}
   */
  async stopEnvironment(workspaceId) {
    const id = String(workspaceId);
    const envRecord = this.activeEnvironments.get(id);
    if (!envRecord) {
      // Check Docker directly in case the container exists outside this process map
      const existing = await this.listManagedContainers({ workspaceId: id, all: true }).catch(
        () => []
      );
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
   *
   * @param {string} workspaceId
   * @returns {object|null}
   */
  getEnvironment(workspaceId) {
    const record = this.activeEnvironments.get(String(workspaceId));
    if (!record) return null;
    return {
      containerId: record.containerId,
      mode: record.mode,
      image: record.image,
      securityPolicy: record.securityPolicy,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
    };
  }

  /**
   * Stops the idle reaper and cleans up all active containers in this scope.
   *
   * @returns {Promise<void>}
   */
  async cleanupAll() {
    this.stopIdleReaper();
    const ids = Array.from(this.activeEnvironments.keys());
    await Promise.all(ids.map((id) => this.stopEnvironment(id)));
  }
}

export const containerManager = new ContainerManager();
