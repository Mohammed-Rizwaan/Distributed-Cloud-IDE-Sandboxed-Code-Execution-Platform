import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

function parseAllowedOrigins(raw) {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const mongodbUri = (process.env.MONGODB_URI || '').trim();
if (!mongodbUri) {
  throw new Error(
    'Missing required environment variable MONGODB_URI. Create a .env file at the repository root (see .env.example).'
  );
}

const corsOriginRaw = process.env.CORS_ORIGIN || 'http://localhost:5173,http://127.0.0.1:5173';
const allowedOrigins = parseAllowedOrigins(corsOriginRaw);
if (allowedOrigins.length === 0) {
  throw new Error('CORS_ORIGIN must contain at least one allowed origin URL.');
}

const sessionSecret = (process.env.SESSION_SECRET || '').trim();
if (sessionSecret.length < 32) {
  throw new Error(
    'Missing or weak SESSION_SECRET environment variable (must be at least 32 characters, no default).'
  );
}

const runnerUrl = (process.env.RUNNER_URL || '').trim().replace(/\/$/, '');
const runnerToken = (process.env.RUNNER_TOKEN || '').trim();
if (runnerUrl && !runnerToken) {
  throw new Error('RUNNER_TOKEN is required when RUNNER_URL is set (no default).');
}

/**
 * Centralized runtime configuration loaded from environment variables.
 * No silent fallbacks for MongoDB or Docker.
 */
export const env = {
  host: process.env.HOST || '127.0.0.1',
  port: Number.parseInt(process.env.PORT || '4000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  corsOrigin: allowedOrigins[0],
  allowedOrigins,
  mongodbUri,
  sessionSecret,
  sessionTtlMs: Number.parseInt(process.env.SESSION_TTL_MS || String(7 * 24 * 60 * 60 * 1000), 10),
  trustProxy: process.env.TRUST_PROXY === 'true',
  maxContainersPerUser: Number.parseInt(process.env.MAX_CONTAINERS_PER_USER || '3', 10),
  runnerUrl,
  runnerToken,
  dockerHost:
    process.env.DOCKER_HOST ||
    (process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock'),
  dockerBin: (process.env.DOCKER_BIN || 'docker').trim(),
  sandboxImage: process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest',
  containerLabelScope: (process.env.CONTAINER_LABEL_SCOPE || 'dev').trim(),
  defaultMemoryMb: Number.parseInt(process.env.SANDBOX_DEFAULT_MEMORY_MB || '256', 10),
  defaultCpuQuota: Number.parseInt(process.env.SANDBOX_DEFAULT_CPU_QUOTA || '50000', 10),
  defaultPidsLimit: Number.parseInt(process.env.SANDBOX_DEFAULT_PIDS_LIMIT || '64', 10),
  dockerApiTimeoutMs: Number.parseInt(process.env.DOCKER_API_TIMEOUT_MS || '10000', 10),
  dockerExecTimeoutMs: Number.parseInt(
    process.env.DOCKER_EXEC_TIMEOUT_MS || process.env.SANDBOX_TIMEOUT_MS || '30000',
    10
  ),
  maxRunOutputBytes: Number.parseInt(process.env.MAX_RUN_OUTPUT_BYTES || String(256 * 1024), 10),
  maxRunsPerWorkspace: Number.parseInt(process.env.MAX_RUNS_PER_WORKSPACE || '2', 10),
  maxTotalRuns: Number.parseInt(process.env.MAX_TOTAL_RUNS || '6', 10),
  maxWorkspaceBytes: Number.parseInt(
    process.env.MAX_WORKSPACE_BYTES || String(100 * 1024 * 1024),
    10
  ),
  maxTerminalsPerWorkspace: Number.parseInt(
    process.env.MAX_TERMINALS_PER_WORKSPACE || '3',
    10
  ),
  maxLspContainers: Number.parseInt(process.env.MAX_LSP_CONTAINERS || '4', 10),
  lspMemoryMb: Math.min(Number.parseInt(process.env.LSP_MEMORY_MB || '512', 10), 1024),
  lspPidsLimit: Math.min(Number.parseInt(process.env.LSP_PIDS_LIMIT || '128', 10), 256),
  lspIdleTimeoutMs: Number.parseInt(process.env.LSP_IDLE_TIMEOUT_MS || '300000', 10),
  containerIdleTimeoutMs: Number.parseInt(
    process.env.CONTAINER_IDLE_TIMEOUT_MS || '600000',
    10
  ),
};
