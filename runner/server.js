import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RUNNER_TOKEN = (process.env.RUNNER_TOKEN || '').trim();
if (!RUNNER_TOKEN) {
  console.error('[runner] Fatal: RUNNER_TOKEN environment variable is required (no default).');
  process.exit(1);
}

const PORT = Number.parseInt(process.env.RUNNER_PORT || '5000', 10);
const DOCKER_HOST = process.env.DOCKER_HOST || (process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock');
const SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest';
const CONTAINER_LABEL_SCOPE = (process.env.CONTAINER_LABEL_SCOPE || 'compose').trim();
const DEFAULT_MEMORY_MB = 256;
const DEFAULT_CPU_PERIOD = 100000;
const DEFAULT_CPU_QUOTA = 50000;
const DEFAULT_PIDS_LIMIT = 64;
const DEFAULT_TIMEOUT_MS = Number.parseInt(process.env.DOCKER_EXEC_TIMEOUT_MS || '30000', 10);
const DEFAULT_MAX_OUTPUT_BYTES = Number.parseInt(process.env.MAX_RUN_OUTPUT_BYTES || String(256 * 1024), 10);
const MAX_RUNS_PER_WORKSPACE = Number.parseInt(process.env.MAX_RUNS_PER_WORKSPACE || '2', 10);
const MAX_TOTAL_RUNS = Number.parseInt(process.env.MAX_TOTAL_RUNS || '6', 10);
const DOCKER_API_TIMEOUT_MS = Number.parseInt(process.env.DOCKER_API_TIMEOUT_MS || '10000', 10);
const SECCOMP_PATH = path.resolve(__dirname, '../sandbox/seccomp-profile.json');
const SECCOMP_RAW = fs.readFileSync(SECCOMP_PATH, 'utf8');

const activeRunCounts = new Map();
let totalActiveRuns = 0;

function timingSafeEqualToken(provided) {
  if (!provided || typeof provided !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(RUNNER_TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildReqOptions(method, apiPath, headers = {}, timeoutMs = DOCKER_API_TIMEOUT_MS) {
  const opts = { method, path: apiPath, headers, timeout: timeoutMs };
  if (DOCKER_HOST.startsWith('tcp://') || DOCKER_HOST.startsWith('http://')) {
    const u = new URL(DOCKER_HOST.replace(/^tcp:\/\//, 'http://'));
    opts.hostname = u.hostname;
    opts.port = Number(u.port || 2375);
  } else {
    opts.socketPath = DOCKER_HOST.replace(/^unix:\/\//, '');
  }
  return opts;
}

function dockerRequest(method, apiPath, body = null, timeoutMs = DOCKER_API_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = {
      'Content-Type': 'application/json',
      ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
    };
    const req = http.request(buildReqOptions(method, apiPath, headers, timeoutMs), (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = raw;
        try {
          data = raw ? JSON.parse(raw) : null;
        } catch {}
        resolve({ status: res.statusCode || 500, data });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Docker API timeout (${method} ${apiPath})`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createDockerStreamParser({ onStdout, onStderr }) {
  let pending = Buffer.alloc(0);
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const streamType = pending[0];
        const zeroPad = pending[1] === 0 && pending[2] === 0 && pending[3] === 0;
        const size = pending.readUInt32BE(4);
        if ((streamType !== 0 && streamType !== 1 && streamType !== 2) || !zeroPad) {
          throw new Error('Invalid Docker stream frame');
        }
        if (pending.length < 8 + size) return;
        const payload = pending.subarray(8, 8 + size);
        pending = pending.subarray(8 + size);
        if (streamType === 1) onStdout(payload);
        else if (streamType === 2) onStderr(payload);
      }
    },
  };
}

function resolveRunCommand(rawFilePath) {
  if (!rawFilePath || typeof rawFilePath !== 'string') {
    throw new Error('filePath is required');
  }
  const posix = rawFilePath.replace(/\\/g, '/').trim();
  const segs = posix.split('/').filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '..' || s === '.') || posix.includes('\0')) {
    throw new Error('Invalid filePath');
  }
  const rel = segs.join('/');
  const base = path.posix.basename(rel);
  const ext = path.posix.extname(rel).toLowerCase();

  if (base === 'package.json') {
    const dir = path.posix.dirname(rel);
    return dir && dir !== '.' ? ['npm', '--prefix', dir, 'start'] : ['npm', 'start'];
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return ['node', rel];
  }
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    return ['node', '--experimental-strip-types', rel];
  }
  if (ext === '.py') {
    return ['python3', rel];
  }
  if (ext === '.cpp' || ext === '.cc' || ext === '.cxx') {
    return [
      'sh',
      '-c',
      'out="/workspace/.cloudide-run-$$.out"; g++ -std=c++17 -O2 "$1" -o "$out" && "$out"; rc=$?; rm -f "$out"; exit $rc',
      'cpp-run',
      rel,
    ];
  }
  throw new Error(`Unsupported file type "${base}". Runnable types: .js, .mjs, .cjs, .ts, .py, .cpp, package.json.`);
}

function buildOwnHardenedHostConfig(volumeName) {
  const memoryBytes = DEFAULT_MEMORY_MB * 1024 * 1024;
  return {
    Binds: [`${volumeName}:/workspace:rw`],
    Memory: memoryBytes,
    MemorySwap: memoryBytes,
    CpuPeriod: DEFAULT_CPU_PERIOD,
    CpuQuota: DEFAULT_CPU_QUOTA,
    CpuShares: 512,
    PidsLimit: DEFAULT_PIDS_LIMIT,
    OomKillDisable: false,
    Init: true,
    Privileged: false,
    ReadonlyRootfs: true,
    Tmpfs: {
      '/tmp': 'rw,noexec,nosuid,size=64m',
      '/var/tmp': 'rw,noexec,nosuid,size=16m',
    },
    PidMode: '',
    IpcMode: 'private',
    NetworkMode: 'none',
    CapDrop: ['ALL'],
    CapAdd: [],
    SecurityOpt: ['no-new-privileges:true', `seccomp=${SECCOMP_RAW}`],
    Ulimits: [
      { Name: 'nofile', Soft: 256, Hard: 512 },
      { Name: 'nproc', Soft: DEFAULT_PIDS_LIMIT, Hard: DEFAULT_PIDS_LIMIT },
      { Name: 'fsize', Soft: 32 * 1024 * 1024, Hard: 32 * 1024 * 1024 },
      { Name: 'core', Soft: 0, Hard: 0 },
    ],
    AutoRemove: false,
    LogConfig: { Type: 'json-file', Config: { 'max-size': '5m', 'max-file': '2' } },
  };
}

async function removeContainer(containerId) {
  try {
    await dockerRequest('POST', `/containers/${containerId}/stop?t=2`);
  } catch {}
  try {
    await dockerRequest('DELETE', `/containers/${containerId}?force=true`);
  } catch {}
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len > 64 * 1024) {
        req.destroy(new Error('Request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function handleRun(req, res) {
  if (!timingSafeEqualToken(req.headers['x-runner-token'])) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized runner request' }));
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
    return;
  }

  // STRICT ALLOWLIST: only workspaceId, filePath, and clamped timeoutMs/maxOutputBytes.
  // Any caller-supplied command, cmd, volumeName, resourceLimits, hostConfig, image, env, or user is IGNORED.
  const safeWorkspaceId = String(body.workspaceId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeWorkspaceId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Valid workspaceId is required' }));
    return;
  }

  let cmdArray;
  try {
    cmdArray = resolveRunCommand(body.filePath);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
    return;
  }

  const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS, 100), 60_000);
  const maxOutputBytes = Math.min(
    Math.max(Number(body.maxOutputBytes) || DEFAULT_MAX_OUTPUT_BYTES, 1024),
    1024 * 1024
  );

  // Concurrency limits
  const wsRuns = activeRunCounts.get(safeWorkspaceId) || 0;
  if (totalActiveRuns >= MAX_TOTAL_RUNS) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Server is busy: maximum concurrent runs (${MAX_TOTAL_RUNS}) reached.` }));
    return;
  }
  if (wsRuns >= MAX_RUNS_PER_WORKSPACE) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Workspace is busy: maximum concurrent runs (${MAX_RUNS_PER_WORKSPACE}) reached.` }));
    return;
  }

  activeRunCounts.set(safeWorkspaceId, wsRuns + 1);
  totalActiveRuns += 1;

  const volumeName = `cloudide-ws-${CONTAINER_LABEL_SCOPE}-${safeWorkspaceId}`;
  const containerName = `cloudide-run-${CONTAINER_LABEL_SCOPE}-${safeWorkspaceId.slice(0, 12)}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  let containerId = null;

  try {
    // Runner builds its own hardened HostConfig — never trusts caller limits
    const hostConfig = buildOwnHardenedHostConfig(volumeName);
    const startupStart = Date.now();

    const createRes = await dockerRequest('POST', `/containers/create?name=${encodeURIComponent(containerName)}`, {
      Image: SANDBOX_IMAGE,
      Cmd: cmdArray,
      WorkingDir: '/workspace',
      User: '1001:1001',
      Tty: false,
      AttachStdout: true,
      AttachStderr: true,
      NetworkDisabled: true,
      Env: ['HOME=/workspace', 'NODE_ENV=sandbox', 'PYTHONDONTWRITEBYTECODE=1', 'PYTHONUNBUFFERED=1', 'UV_USE_IO_URING=0'],
      Labels: {
        'cloudide.managed': 'true',
        'cloudide.scope': CONTAINER_LABEL_SCOPE,
        'cloudide.workspaceId': safeWorkspaceId,
        'cloudide.role': 'run',
      },
      HostConfig: hostConfig,
    });

    if (createRes.status < 200 || createRes.status >= 300 || !createRes.data?.Id) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: createRes.data?.message || 'Failed to create run container' }));
      return;
    }
    containerId = createRes.data.Id;

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    });

    const writeEvent = (obj) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify(obj)}\n`);
      }
    };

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
      await removeContainer(containerId);
    };

    await new Promise((resolve, reject) => {
      const attachReq = http.request(
        buildReqOptions(
          'POST',
          `/containers/${containerId}/attach?stream=1&stdout=1&stderr=1`,
          { Connection: 'Upgrade', Upgrade: 'tcp' },
          0
        )
      );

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
          if (totalBytes > maxOutputBytes) {
            stopAndDestroy('output_limit').finally(() => finish());
            return;
          }
          writeEvent({ type: 'stdout', data: chunk.toString('utf8') });
        },
        onStderr: (chunk) => {
          if (stopping || timedOut || outputLimitExceeded) return;
          totalBytes += chunk.length;
          if (totalBytes > maxOutputBytes) {
            stopAndDestroy('output_limit').finally(() => finish());
            return;
          }
          writeEvent({ type: 'stderr', data: chunk.toString('utf8') });
        },
      });

      attachReq.on('upgrade', async (_r, socket, head) => {
        activeSocket = socket;
        if (head?.length) parser.push(head);
        socket.on('data', (c) => {
          try { parser.push(c); } catch (e) { socket.destroy(); finish(e); }
        });
        socket.on('end', () => { if (!stopping) finish(); });
        socket.on('close', () => { if (!stopping) finish(); });
        socket.on('error', (err) => { if (!stopping) finish(timedOut || outputLimitExceeded ? undefined : err); });

        try {
          const startRes = await dockerRequest('POST', `/containers/${containerId}/start`);
          if (startRes.status !== 204 && startRes.status !== 304) {
            throw new Error(`Failed to start run container: HTTP ${startRes.status}`);
          }
          containerStartupMs = Date.now() - startupStart;
          timer = setTimeout(() => stopAndDestroy('timeout').finally(() => finish()), timeoutMs);
        } catch (err) {
          socket.destroy();
          finish(err);
        }
      });

      attachReq.on('error', (err) => {
        if (stopping || timedOut || outputLimitExceeded) finish();
        else finish(err);
      });

      attachReq.end();
    });

    let exitCode = timedOut ? 124 : outputLimitExceeded ? 137 : 0;
    let oomKilled = false;
    if (!timedOut && !outputLimitExceeded) {
      const inspect = await dockerRequest('GET', `/containers/${containerId}/json`).catch(() => null);
      if (inspect?.status === 200 && inspect.data?.State) {
        oomKilled = Boolean(inspect.data.State.OOMKilled);
        exitCode = inspect.data.State.ExitCode ?? 0;
      }
    }

    writeEvent({
      type: 'done',
      command: cmdArray.join(' '),
      exitCode,
      timedOut,
      outputLimitExceeded,
      oomKilled,
      containerStartupMs,
      durationMs: Date.now() - runStart,
    });
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Runner execution failed' }));
    } else if (!res.writableEnded) {
      res.write(`${JSON.stringify({ type: 'error', error: err.message || 'Runner execution failed' })}\n`);
      res.end();
    }
  } finally {
    if (containerId) {
      await removeContainer(containerId);
    }
    const next = (activeRunCounts.get(safeWorkspaceId) || 1) - 1;
    if (next <= 0) activeRunCounts.delete(safeWorkspaceId);
    else activeRunCounts.set(safeWorkspaceId, next);
    totalActiveRuns = Math.max(0, totalActiveRuns - 1);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    try {
      const ping = await dockerRequest('GET', '/_ping', null, 3000);
      const img = await dockerRequest('GET', `/images/${encodeURIComponent(SANDBOX_IMAGE)}/json`, null, 3000);
      const ok = ping.status === 200 && img.status === 200;
      res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: ok ? 'ok' : 'degraded', docker: ping.status === 200 ? 'ok' : 'unavailable', image: img.status === 200 ? 'ok' : 'missing' }));
    } catch {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'degraded', docker: 'unavailable' }));
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/run') {
    await handleRun(req, res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[runner] Listening on internal port ${PORT} | scope=${CONTAINER_LABEL_SCOPE} | image=${SANDBOX_IMAGE}`);
});
