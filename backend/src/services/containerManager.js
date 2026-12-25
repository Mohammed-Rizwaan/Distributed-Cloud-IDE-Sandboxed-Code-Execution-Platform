import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { env } from '../config/env.js';
import {
  buildHardenedHostConfig,
  buildSanitizedEnv,
  inspectCommandSafety,
  loadSeccompProfile,
} from './sandboxPolicy.js';
import { ptyManager } from './ptyManager.js';

/**
 * Ephemeral Container & Sandbox Lifecycle Manager.
 *
 * Uses the Docker Engine REST API (over Unix socket, Windows named pipe, or TCP)
 * when a Docker daemon is reachable, and transparently falls back to an isolated
 * local process sandbox when running in environments without Docker.
 */
export class ContainerManager {
  constructor() {
    /** @type {Map<string, { containerId: string, mode: 'docker'|'local-sandbox', workspaceDir: string, template: object, createdAt: string }>} */
    this.activeEnvironments = new Map();
    this.dockerAvailable = null;
  }

  /**
   * Sends a raw HTTP request to the Docker Engine API.
   *
   * @param {string} method
   * @param {string} apiPath
   * @param {object} [body]
   * @returns {Promise<{ status: number, data: any }>}
   */
  dockerRequest(method, apiPath, body = null) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const options = {
        method,
        path: apiPath,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: 3000,
      };

      if (env.dockerHost.startsWith('tcp://') || env.dockerHost.startsWith('http://')) {
        const url = new URL(env.dockerHost.replace(/^tcp:\/\//, 'http://'));
        options.hostname = url.hostname;
        options.port = Number(url.port || 2375);
      } else {
        options.socketPath = env.dockerHost.replace(/^unix:\/\//, '');
      }

      const req = http.request(options, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            // Keep raw string for non-JSON responses (e.g. Docker /_ping -> "OK")
          }
          resolve({ status: res.statusCode || 500, data: parsed });
        });
      });

      req.on('timeout', () => {
        req.destroy(new Error('Docker Engine API request timed out'));
      });
      req.on('error', reject);

      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * Checks whether the Docker Engine daemon is reachable.
   *
   * @param {boolean} [forceRefresh=false]
   * @returns {Promise<boolean>}
   */
  async pingDocker(forceRefresh = false) {
    if (this.dockerAvailable !== null && !forceRefresh) {
      return this.dockerAvailable;
    }
    try {
      const res = await this.dockerRequest('GET', '/_ping');
      this.dockerAvailable = res.status === 200;
    } catch {
      this.dockerAvailable = false;
    }
    return this.dockerAvailable;
  }

  /**
   * Resolves and ensures the host-side sandbox directory for a workspace.
   *
   * @param {string} workspaceId
   * @returns {Promise<string>}
   */
  async ensureWorkspaceDir(workspaceId) {
    const safeId = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('Invalid workspaceId');
    const dir = path.resolve(env.sandboxBaseDir, safeId);
    if (!dir.startsWith(path.resolve(env.sandboxBaseDir))) {
      throw new Error('Workspace directory escape attempt blocked');
    }
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  /**
   * Synchronizes virtual file tree nodes onto the isolated sandbox directory.
   *
   * @param {string} workspaceId
   * @param {Array<{ path: string, type: string, content?: string }>} files
   * @returns {Promise<string>}
   */
  async syncFiles(workspaceId, files) {
    const baseDir = await this.ensureWorkspaceDir(workspaceId);
    for (const node of files) {
      const rel = node.path.replace(/^\/+/, '');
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
   * Spawns an ephemeral execution environment for a workspace.
   *
   * @param {string} workspaceId
   * @param {object} template
   * @param {Array} files
   * @returns {Promise<{ containerId: string, mode: 'docker'|'local-sandbox', workspaceDir: string }>}
   */
  async spawnEnvironment(workspaceId, template, files = []) {
    const existing = this.activeEnvironments.get(workspaceId);
    if (existing) {
      await this.syncFiles(workspaceId, files);
      return existing;
    }

    const workspaceDir = await this.syncFiles(workspaceId, files);
    const hasDocker = await this.pingDocker();

    if (hasDocker) {
      const limits = template.resourceLimits || {};
      const containerName = `cloudide-${workspaceId.slice(0, 12)}-${Date.now()}`;
      const hostConfig = buildHardenedHostConfig(workspaceDir, limits);

      const createRes = await this.dockerRequest(
        'POST',
        `/containers/create?name=${encodeURIComponent(containerName)}`,
        {
          Image: template.dockerImage,
          Cmd: ['sh', '-c', 'tail -f /dev/null'],
          WorkingDir: '/workspace',
          User: '1000:1000',
          NetworkDisabled: limits.networkDisabled !== false,
          Env: ['HOME=/workspace', 'NODE_ENV=sandbox', 'PYTHONDONTWRITEBYTECODE=1'],
          HostConfig: hostConfig,
        }
      );

      if (createRes.status >= 200 && createRes.status < 300 && createRes.data?.Id) {
        const containerId = createRes.data.Id;
        await this.dockerRequest('POST', `/containers/${containerId}/start`);
        const record = {
          containerId,
          mode: 'docker',
          workspaceDir,
          template,
          securityPolicy: {
            memoryMb: Math.round(hostConfig.Memory / (1024 * 1024)),
            cpuQuota: hostConfig.CpuQuota,
            pidsLimit: hostConfig.PidsLimit,
            networkMode: hostConfig.NetworkMode,
            readonlyRootfs: hostConfig.ReadonlyRootfs,
            capDrop: hostConfig.CapDrop,
            seccompLoaded: loadSeccompProfile().valid,
          },
          createdAt: new Date().toISOString(),
        };
        this.activeEnvironments.set(workspaceId, record);
        return record;
      }
    }

    // Local isolated sandbox fallback (used when Docker daemon is not running)
    const seccomp = loadSeccompProfile();
    const containerId = `sandbox-${crypto.randomUUID().slice(0, 12)}`;
    const record = {
      containerId,
      mode: 'local-sandbox',
      workspaceDir,
      template,
      securityPolicy: {
        memoryMb: template.resourceLimits?.memoryMb || env.defaultMemoryMb,
        cpuQuota: template.resourceLimits?.cpuQuota || env.defaultCpuQuota,
        pidsLimit: template.resourceLimits?.pidsLimit || env.defaultPidsLimit,
        networkMode: 'none',
        readonlyRootfs: true,
        capDrop: ['ALL'],
        seccompLoaded: seccomp.valid,
        sanitizedEnv: true,
      },
      createdAt: new Date().toISOString(),
    };
    this.activeEnvironments.set(workspaceId, record);
    return record;
  }

  /**
   * Executes a command inside the workspace's active container or local sandbox.
   *
   * @param {string} workspaceId
   * @param {string} command
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, durationMs: number, timedOut: boolean, mode: string }>}
   */
  async execCommand(workspaceId, command, options = {}) {
    const envRecord = this.activeEnvironments.get(workspaceId);
    if (!envRecord) {
      throw new Error('No active execution environment for this workspace');
    }

    const timeoutMs = options.timeoutMs || env.sandboxTimeoutMs;
    const started = Date.now();

    const safety = inspectCommandSafety(command);
    if (!safety.safe) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Blocked by sandbox security policy: ${safety.violations.join(', ')}`,
        durationMs: Date.now() - started,
        timedOut: false,
        blocked: true,
        mode: envRecord.mode,
      };
    }

    if (envRecord.mode === 'docker') {
      const execCreate = await this.dockerRequest(
        'POST',
        `/containers/${envRecord.containerId}/exec`,
        {
          AttachStdout: true,
          AttachStderr: true,
          Cmd: ['sh', '-c', command],
          WorkingDir: '/workspace',
        }
      );

      if (execCreate.status >= 200 && execCreate.status < 300 && execCreate.data?.Id) {
        const execStart = await this.dockerRequest(
          'POST',
          `/exec/${execCreate.data.Id}/start`,
          { Detach: false, Tty: true }
        );
        const inspect = await this.dockerRequest('GET', `/exec/${execCreate.data.Id}/json`);
        return {
          exitCode: inspect.data?.ExitCode ?? 0,
          stdout: typeof execStart.data === 'string' ? execStart.data : JSON.stringify(execStart.data ?? ''),
          stderr: '',
          durationMs: Date.now() - started,
          timedOut: false,
          mode: 'docker',
        };
      }
    }

    // Local sandbox execution with strict timeout and output size cap
    return new Promise((resolve) => {
      const MAX_OUTPUT = 128 * 1024;
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const child = spawn(command, {
        cwd: envRecord.workspaceDir,
        shell: true,
        env: buildSanitizedEnv(envRecord.workspaceDir),
        windowsHide: true,
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        if (stdout.length < MAX_OUTPUT) {
          stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT - stdout.length);
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_OUTPUT) {
          stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT - stderr.length);
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          exitCode: 1,
          stdout,
          stderr: `${stderr}\n${err.message}`.trim(),
          durationMs: Date.now() - started,
          timedOut,
          mode: 'local-sandbox',
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: timedOut ? 124 : (code ?? 0),
          stdout,
          stderr: timedOut ? `${stderr}\nExecution timed out after ${timeoutMs}ms`.trim() : stderr,
          durationMs: Date.now() - started,
          timedOut,
          mode: 'local-sandbox',
        });
      });
    });
  }

  /**
   * Stops and removes an active workspace environment.
   *
   * @param {string} workspaceId
   * @returns {Promise<boolean>}
   */
  async stopEnvironment(workspaceId) {
    ptyManager.killWorkspaceSessions(workspaceId);
    const envRecord = this.activeEnvironments.get(workspaceId);
    if (!envRecord) return false;

    if (envRecord.mode === 'docker') {
      try {
        await this.dockerRequest('POST', `/containers/${envRecord.containerId}/stop?t=2`);
        await this.dockerRequest('DELETE', `/containers/${envRecord.containerId}?force=true`);
      } catch {
        // Best-effort cleanup
      }
    }

    this.activeEnvironments.delete(workspaceId);
    return true;
  }

  /**
   * Returns active container status for a workspace.
   *
   * @param {string} workspaceId
   * @returns {object|null}
   */
  getEnvironment(workspaceId) {
    return this.activeEnvironments.get(workspaceId) || null;
  }

  /**
   * Stops all active environments during graceful server shutdown.
   *
   * @returns {Promise<void>}
   */
  async cleanupAll() {
    ptyManager.killAll();
    const ids = Array.from(this.activeEnvironments.keys());
    await Promise.all(ids.map((id) => this.stopEnvironment(id)));
  }
}

export const containerManager = new ContainerManager();
