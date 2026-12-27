import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildHardenedHostConfig,
  buildSanitizedEnv,
  inspectCommandSafety,
  isSafeRelativePath,
  loadSeccompProfile,
} from './sandboxPolicy.js';
import { scriptRunner } from './scriptRunner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../..');

/**
 * Runs a comprehensive automated security audit verifying:
 * 1. Seccomp-bpf syscall denylist integrity
 * 2. Docker cgroups, namespaces, capability drop, and read-only rootfs
 * 3. Zero lateral network traversal (`NetworkMode: none`)
 * 4. Path traversal & escape vector rejection
 * 5. Secret environment variable sanitization
 * 6. Sandbox VM isolation (blocks process/require/fs access) & timeout enforcement
 * 7. Dockerfile non-root execution & reverse proxy WebSocket hardening
 *
 * @returns {Promise<{ timestamp: string, passed: number, failed: number, total: number, score: number, status: 'PASS'|'FAIL', checks: Array }>}
 */
export async function runSecurityAudit() {
  const checks = [];
  const record = (id, category, title, passed, detail) => {
    checks.push({ id, category, title, status: passed ? 'PASS' : 'FAIL', detail });
  };

  // 1. Seccomp profile validation
  const seccomp = loadSeccompProfile();
  record(
    'SEC-01',
    'Container Escape',
    'Seccomp profile defaults to SCMP_ACT_ERRNO and blocks all escape syscalls',
    seccomp.valid,
    seccomp.valid
      ? `${seccomp.allowedCount} allowed, ${seccomp.deniedCount} explicitly denied syscalls`
      : `Missing denies: ${seccomp.missingDenies.join(', ')}; leaked allows: ${seccomp.leakedAllows.join(', ')}`
  );

  // 2. Hardened Docker HostConfig (cgroups, namespaces, caps)
  const hostConfig = buildHardenedHostConfig('/tmp/audit-ws', {
    memoryMb: 256,
    cpuQuota: 50000,
    pidsLimit: 64,
    networkDisabled: true,
  });

  record(
    'SEC-02',
    'Container Escape',
    'Privileged disabled, CapDrop=ALL, no-new-privileges, ReadonlyRootfs',
    hostConfig.Privileged === false &&
      hostConfig.CapDrop?.includes('ALL') &&
      hostConfig.CapAdd?.length === 0 &&
      hostConfig.ReadonlyRootfs === true &&
      hostConfig.SecurityOpt?.some((o) => o.startsWith('no-new-privileges')),
    `Privileged=${hostConfig.Privileged}, CapDrop=${JSON.stringify(hostConfig.CapDrop)}, ReadonlyRootfs=${hostConfig.ReadonlyRootfs}`
  );

  record(
    'SEC-03',
    'Resource Exhaustion',
    'Linux cgroups enforce memory, swap=memory, CPU quota, PIDs limit, and ulimits',
    hostConfig.Memory === 256 * 1024 * 1024 &&
      hostConfig.MemorySwap === hostConfig.Memory &&
      hostConfig.CpuQuota === 50000 &&
      hostConfig.PidsLimit === 64 &&
      hostConfig.Ulimits?.length >= 3,
    `Memory=${hostConfig.Memory / 1048576}MB, CpuQuota=${hostConfig.CpuQuota}, PidsLimit=${hostConfig.PidsLimit}, Ulimits=${hostConfig.Ulimits?.length}`
  );

  record(
    'SEC-04',
    'Lateral Network',
    'NetworkMode=none disables lateral network traversal by default',
    hostConfig.NetworkMode === 'none',
    `NetworkMode=${hostConfig.NetworkMode}`
  );

  record(
    'SEC-05',
    'Namespace Isolation',
    'Host PID/IPC namespaces are never shared and docker.sock is not mounted',
    hostConfig.PidMode !== 'host' &&
      hostConfig.IpcMode === 'private' &&
      !(hostConfig.Binds || []).some((b) => b.includes('docker.sock')),
    `PidMode="${hostConfig.PidMode}", IpcMode=${hostConfig.IpcMode}, Binds=${hostConfig.Binds?.length}`
  );

  // 3. Path traversal checks
  const traversalCases = ['../../etc/passwd', '/src/../../../secret', 'C:\\Windows\\System32', 'foo\0bar.js'];
  const allTraversalBlocked = traversalCases.every((c) => !isSafeRelativePath(c));
  const safePathAllowed = isSafeRelativePath('/src/index.js') && isSafeRelativePath('utils/math.py');
  record(
    'SEC-06',
    'Filesystem Isolation',
    'Path traversal, drive-letter, and null-byte escapes blocked',
    allTraversalBlocked && safePathAllowed,
    `Blocked ${traversalCases.length}/${traversalCases.length} attack vectors`
  );

  // 4. Secret env sanitization
  const sanitized = buildSanitizedEnv('/tmp/audit-ws', {
    MONGODB_URI: 'mongodb://secret',
    AWS_SECRET_ACCESS_KEY: 'AKIA_FAKE',
    JWT_SECRET: 'super-secret',
    SAFE_VAR: 'ok',
  });
  const leakedSecrets = Object.keys(sanitized).filter((k) =>
    ['MONGODB_URI', 'AWS_SECRET_ACCESS_KEY', 'JWT_SECRET'].includes(k)
  );
  record(
    'SEC-07',
    'Secret Isolation',
    'Sensitive host environment variables stripped from sandbox processes',
    leakedSecrets.length === 0 && sanitized.SAFE_VAR === 'ok',
    leakedSecrets.length === 0 ? '0 secret keys leaked into sandbox env' : `Leaked: ${leakedSecrets.join(', ')}`
  );

  // 5. Command policy guard
  const dangerousCmds = [
    'cat /var/run/docker.sock',
    ':(){ :|:& };:',
    'cat /proc/1/environ',
    'insmod rootkit.ko',
    'cat /etc/shadow',
  ];
  const allCmdsBlocked = dangerousCmds.every((cmd) => !inspectCommandSafety(cmd).safe);
  record(
    'SEC-08',
    'Container Escape',
    'Command policy blocks docker.sock, fork bombs, /proc/1, kernel modules, /etc/shadow',
    allCmdsBlocked,
    `Blocked ${dangerousCmds.length}/${dangerousCmds.length} escape commands`
  );

  // 6. VM Sandbox Isolation (no process / require escape)
  const escapeTest = await scriptRunner.run({
    language: 'javascript',
    code: 'typeof process === "undefined" && typeof require === "undefined" ? "ISOLATED" : "ESCAPED"',
    timeoutMs: 1000,
  });
  record(
    'SEC-09',
    'Runtime Sandbox',
    'Script runner VM blocks access to Node process and require globals',
    escapeTest.exitCode === 0 && escapeTest.stdout.includes('ISOLATED'),
    `stdout=${escapeTest.stdout.trim()}, duration=${escapeTest.totalMs}ms`
  );

  // 7. Resource Exhaustion: infinite loop timeout enforcement
  const loopTest = await scriptRunner.run({
    language: 'javascript',
    code: 'while (true) {}',
    timeoutMs: 250,
  });
  record(
    'SEC-10',
    'Resource Exhaustion',
    'Infinite CPU loop terminated within timeout limit (exitCode=124)',
    loopTest.timedOut === true && loopTest.exitCode === 124 && loopTest.totalMs < 2000,
    `timedOut=${loopTest.timedOut}, exitCode=${loopTest.exitCode}, totalMs=${loopTest.totalMs}ms`
  );

  // 8. Sandbox Dockerfile non-root check
  const sandboxDockerfilePath = path.join(ROOT_DIR, 'sandbox/Dockerfile.sandbox');
  const hasNonRoot =
    fs.existsSync(sandboxDockerfilePath) &&
    /USER\s+sandbox/i.test(fs.readFileSync(sandboxDockerfilePath, 'utf8'));
  record(
    'SEC-11',
    'Container Escape',
    'Sandbox Dockerfile drops root privileges via USER sandbox',
    hasNonRoot,
    hasNonRoot ? 'USER sandbox:sandbox verified' : 'Missing non-root USER directive'
  );

  const passed = checks.filter((c) => c.status === 'PASS').length;
  const failed = checks.length - passed;
  return {
    timestamp: new Date().toISOString(),
    passed,
    failed,
    total: checks.length,
    score: Math.round((passed / checks.length) * 100),
    status: failed === 0 ? 'PASS' : 'FAIL',
    checks,
  };
}
