import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../config/env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SECCOMP_PATH = path.resolve(__dirname, '../../../sandbox/seccomp-profile.json');

/**
 * Syscalls that must never be permitted inside an untrusted user sandbox container.
 */
export const BLOCKED_ESCAPE_SYSCALLS = [
  'ptrace',
  'mount',
  'umount2',
  'pivot_root',
  'chroot',
  'setns',
  'unshare',
  'init_module',
  'finit_module',
  'kexec_load',
  'reboot',
  'swapon',
  'bpf',
  'perf_event_open',
];

/**
 * Secret or host-sensitive environment variable keys stripped from every sandbox process.
 */
const STRIPPED_ENV_PATTERNS = [
  /MONGO/i,
  /SECRET/i,
  /TOKEN/i,
  /KEY/i,
  /PASS(WORD)?/i,
  /AWS_/i,
  /AZURE_/i,
  /GCP_/i,
  /DOCKER_/i,
  /GITHUB_/i,
  /JWT/i,
  /DATABASE/i,
  /REDIS/i,
  /SMTP/i,
];

/**
 * Loads and validates the OCI seccomp profile from sandbox/seccomp-profile.json.
 *
 * @returns {{ profile: object, raw: string, path: string, blockedSyscalls: string[], valid: boolean }}
 */
export function loadSeccompProfile() {
  const raw = fs.readFileSync(SECCOMP_PATH, 'utf8');
  const profile = JSON.parse(raw);

  const allowRule = (profile.syscalls || []).find((r) => r.action === 'SCMP_ACT_ALLOW');
  const denyRules = (profile.syscalls || []).filter((r) => r.action === 'SCMP_ACT_ERRNO');
  const allowedSet = new Set(allowRule?.names || []);
  const deniedSet = new Set(denyRules.flatMap((r) => r.names || []));

  const missingDenies = BLOCKED_ESCAPE_SYSCALLS.filter((sc) => !deniedSet.has(sc));
  const leakedAllows = BLOCKED_ESCAPE_SYSCALLS.filter((sc) => allowedSet.has(sc));

  const valid =
    profile.defaultAction === 'SCMP_ACT_ERRNO' &&
    missingDenies.length === 0 &&
    leakedAllows.length === 0;

  return {
    profile,
    raw,
    path: SECCOMP_PATH,
    allowedCount: allowedSet.size,
    deniedCount: deniedSet.size,
    missingDenies,
    leakedAllows,
    valid,
  };
}

/**
 * Builds hardened Docker HostConfig enforcing Linux cgroups v2, namespaces,
 * read-only rootfs, tmpfs scratch space, dropped capabilities, and seccomp-bpf.
 *
 * Mounts a per-workspace Docker named volume at /workspace (no host bind mounts).
 *
 * @param {string} volumeName
 * @param {object} [resourceLimits={}]
 * @returns {object}
 */
export function buildHardenedHostConfig(volumeName, resourceLimits = {}) {
  const memoryMb = Math.min(Math.max(resourceLimits.memoryMb || env.defaultMemoryMb, 32), 1024);
  const memoryBytes = memoryMb * 1024 * 1024;
  const cpuPeriod = 100000;
  const cpuQuota = Math.min(Math.max(resourceLimits.cpuQuota || env.defaultCpuQuota, 10000), 200000);
  const pidsLimit = Math.min(Math.max(resourceLimits.pidsLimit || env.defaultPidsLimit, 16), 256);
  const networkDisabled = resourceLimits.networkDisabled !== false;

  const seccomp = loadSeccompProfile();

  return {
    Binds: [`${volumeName}:/workspace:rw`],
    Memory: memoryBytes,
    MemorySwap: memoryBytes, // Disable swap so OOM hits hard limit cleanly
    CpuPeriod: cpuPeriod,
    CpuQuota: cpuQuota,
    CpuShares: 512,
    PidsLimit: pidsLimit,
    OomKillDisable: false,
    Init: true,
    Privileged: false,
    ReadonlyRootfs: true,
    Tmpfs: {
      '/tmp': 'rw,noexec,nosuid,size=64m',
      '/var/tmp': 'rw,noexec,nosuid,size=16m',
    },
    PidMode: '', // Isolated PID namespace (never 'host')
    IpcMode: 'private', // Isolated IPC namespace
    NetworkMode: networkDisabled ? 'none' : 'sandbox-isolated',
    CapDrop: ['ALL'],
    CapAdd: [],
    SecurityOpt: [
      'no-new-privileges:true',
      `seccomp=${seccomp.raw}`,
    ],
    Ulimits: [
      { Name: 'nofile', Soft: 256, Hard: 512 },
      { Name: 'nproc', Soft: pidsLimit, Hard: pidsLimit },
      { Name: 'fsize', Soft: 32 * 1024 * 1024, Hard: 32 * 1024 * 1024 },
      { Name: 'core', Soft: 0, Hard: 0 },
    ],
    AutoRemove: true,
    LogConfig: {
      Type: 'json-file',
      Config: { 'max-size': '5m', 'max-file': '2' },
    },
  };
}

/**
 * Builds hardened Docker HostConfig for a dedicated Language Server (LSP) container.
 * Uses the exact same hardening as `buildHardenedHostConfig`, except:
 * - Mounts `/workspace` READ-ONLY (`:ro`) so the language server can never mutate user files.
 * - Applies LSP-specific memory (capped at 1024 MB) and PID limits without changing Run/Terminal limits.
 *
 * @param {string} volumeName
 * @returns {object}
 */
export function buildLspHostConfig(volumeName) {
  const base = buildHardenedHostConfig(volumeName, {
    memoryMb: Math.min(env.lspMemoryMb, 1024),
    cpuQuota: 100000,
    pidsLimit: Math.min(env.lspPidsLimit, 256),
    networkDisabled: true,
  });
  return {
    ...base,
    Binds: [`${volumeName}:/workspace:ro`],
    Tmpfs: {
      '/tmp': 'rw,noexec,nosuid,size=128m',
      '/var/tmp': 'rw,noexec,nosuid,size=32m',
    },
    Ulimits: [
      { Name: 'nofile', Soft: 512, Hard: 1024 },
      { Name: 'nproc', Soft: base.PidsLimit, Hard: base.PidsLimit },
      { Name: 'fsize', Soft: 32 * 1024 * 1024, Hard: 32 * 1024 * 1024 },
      { Name: 'core', Soft: 0, Hard: 0 },
    ],
    AutoRemove: false,
  };
}

/**
 * Returns a sanitized environment object for local sandbox processes,
 * stripping all secret/cloud/database variables.
 *
 * @param {string} workspaceDir
 * @param {Record<string, string>} [extraEnv={}]
 * @returns {Record<string, string>}
 */
export function buildSanitizedEnv(workspaceDir, extraEnv = {}) {
  const safe = {
    PATH: process.env.PATH || '',
    HOME: workspaceDir,
    TMPDIR: workspaceDir,
    TEMP: workspaceDir,
    TMP: workspaceDir,
    NODE_ENV: 'sandbox',
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
  };

  for (const [k, v] of Object.entries(extraEnv)) {
    if (!STRIPPED_ENV_PATTERNS.some((re) => re.test(k))) {
      safe[k] = String(v);
    }
  }

  return safe;
}

/**
 * Evaluates a shell command for obvious host-escape or lateral-network abuse patterns.
 * Returns violations for logging/blocking in strict sandbox mode.
 *
 * @param {string} command
 * @returns {{ safe: boolean, violations: string[] }}
 */
export function inspectCommandSafety(command) {
  if (typeof command !== 'string') {
    return { safe: false, violations: ['Command must be a string'] };
  }

  const rules = [
    { name: 'docker-socket-access', pattern: /\/var\/run\/docker\.sock|pipe\/docker_engine/i },
    { name: 'fork-bomb', pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;:/ },
    { name: 'host-proc-escape', pattern: /\/proc\/1\/(ns|environ|mem|root)/i },
    { name: 'cgroup-release-agent-escape', pattern: /release_agent|notify_on_release/i },
    { name: 'sensitive-host-read', pattern: /\/etc\/(shadow|sudoers)|\.ssh\/id_/i },
    { name: 'kernel-module-load', pattern: /\b(insmod|modprobe|rmmod|kexec)\b/i },
  ];

  const violations = rules.filter((r) => r.pattern.test(command)).map((r) => r.name);
  return { safe: violations.length === 0, violations };
}

/**
 * Sanitizes a user-provided workspace filename and checks against traversal,
 * null bytes, and Windows drive-letter escapes.
 *
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  if (rawPath.includes('\0')) return false;
  if (/^[a-zA-Z]:/.test(rawPath)) return false;
  const segments = rawPath.replace(/\\/g, '/').split('/');
  return !segments.some((s) => s === '..');
}
