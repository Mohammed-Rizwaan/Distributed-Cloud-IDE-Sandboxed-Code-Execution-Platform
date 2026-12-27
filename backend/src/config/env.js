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

const corsOriginRaw = process.env.CORS_ORIGIN || 'http://localhost:5173';
const allowedOrigins = parseAllowedOrigins(corsOriginRaw);
if (allowedOrigins.length === 0) {
  throw new Error('CORS_ORIGIN must contain at least one allowed origin URL.');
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
  dockerHost:
    process.env.DOCKER_HOST ||
    (process.platform === 'win32' ? '//./pipe/docker_engine' : '/var/run/docker.sock'),
  sandboxImage: process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest',
  containerLabelScope: (process.env.CONTAINER_LABEL_SCOPE || 'dev').trim(),
  sandboxBaseDir: path.resolve(
    process.cwd(),
    process.env.SANDBOX_BASE_DIR || '.sandbox-workspaces'
  ),
  defaultMemoryMb: Number.parseInt(process.env.SANDBOX_DEFAULT_MEMORY_MB || '256', 10),
  defaultCpuQuota: Number.parseInt(process.env.SANDBOX_DEFAULT_CPU_QUOTA || '50000', 10),
  defaultPidsLimit: Number.parseInt(process.env.SANDBOX_DEFAULT_PIDS_LIMIT || '64', 10),
  dockerApiTimeoutMs: Number.parseInt(process.env.DOCKER_API_TIMEOUT_MS || '10000', 10),
  dockerExecTimeoutMs: Number.parseInt(
    process.env.DOCKER_EXEC_TIMEOUT_MS || process.env.SANDBOX_TIMEOUT_MS || '30000',
    10
  ),
  containerIdleTimeoutMs: Number.parseInt(
    process.env.CONTAINER_IDLE_TIMEOUT_MS || '600000',
    10
  ),
};
