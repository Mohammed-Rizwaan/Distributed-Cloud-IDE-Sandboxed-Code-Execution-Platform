import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

/**
 * Centralized runtime configuration loaded from environment variables with safe defaults.
 */
export const env = {
  port: Number.parseInt(process.env.PORT || '4000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
  mongodbUri: process.env.MONGODB_URI || '',
  dockerHost: process.env.DOCKER_HOST || (process.platform === 'win32'
    ? '//./pipe/docker_engine'
    : '/var/run/docker.sock'),
  sandboxBaseDir: path.resolve(
    process.cwd(),
    process.env.SANDBOX_BASE_DIR || '.sandbox-workspaces'
  ),
  defaultMemoryMb: Number.parseInt(process.env.SANDBOX_DEFAULT_MEMORY_MB || '256', 10),
  defaultCpuQuota: Number.parseInt(process.env.SANDBOX_DEFAULT_CPU_QUOTA || '50000', 10),
  defaultPidsLimit: Number.parseInt(process.env.SANDBOX_DEFAULT_PIDS_LIMIT || '64', 10),
  sandboxTimeoutMs: Number.parseInt(process.env.SANDBOX_TIMEOUT_MS || '15000', 10),
};
