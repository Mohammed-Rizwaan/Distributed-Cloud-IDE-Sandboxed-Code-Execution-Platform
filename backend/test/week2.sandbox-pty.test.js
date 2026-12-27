import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {
  BLOCKED_ESCAPE_SYSCALLS,
  buildHardenedHostConfig,
  buildSanitizedEnv,
  inspectCommandSafety,
  isSafeRelativePath,
  loadSeccompProfile,
} from '../src/services/sandboxPolicy.js';
import { PtyManager } from '../src/services/ptyManager.js';

test('seccomp profile defaults to SCMP_ACT_ERRNO and denies all escape syscalls', () => {
  const seccomp = loadSeccompProfile();
  assert.equal(seccomp.valid, true);
  assert.equal(seccomp.profile.defaultAction, 'SCMP_ACT_ERRNO');
  assert.equal(seccomp.missingDenies.length, 0);
  assert.equal(seccomp.leakedAllows.length, 0);
  assert.ok(seccomp.deniedCount >= BLOCKED_ESCAPE_SYSCALLS.length);
});

test('buildHardenedHostConfig enforces cgroups, namespaces, cap drop, and network isolation', () => {
  const hc = buildHardenedHostConfig('/tmp/ws-test', {
    memoryMb: 128,
    cpuQuota: 40000,
    pidsLimit: 32,
    networkDisabled: true,
  });

  assert.equal(hc.Memory, 128 * 1024 * 1024);
  assert.equal(hc.MemorySwap, hc.Memory);
  assert.equal(hc.CpuQuota, 40000);
  assert.equal(hc.PidsLimit, 32);
  assert.equal(hc.Privileged, false);
  assert.equal(hc.ReadonlyRootfs, true);
  assert.equal(hc.NetworkMode, 'none');
  assert.notEqual(hc.PidMode, 'host');
  assert.equal(hc.IpcMode, 'private');
  assert.deepEqual(hc.CapDrop, ['ALL']);
  assert.ok(hc.SecurityOpt.some((o) => o === 'no-new-privileges:true'));
  assert.ok(hc.SecurityOpt.some((o) => o.startsWith('seccomp=')));
  assert.ok(hc.Ulimits.some((u) => u.Name === 'nproc' && u.Hard === 32));
});

test('buildSanitizedEnv strips database, cloud, and token secrets', () => {
  const env = buildSanitizedEnv('/tmp/ws', {
    MONGODB_URI: 'mongodb+srv://secret',
    JWT_SECRET: 'xyz',
    AWS_ACCESS_KEY_ID: 'AKIA123',
    APP_THEME: 'dark',
  });

  assert.equal(env.MONGODB_URI, undefined);
  assert.equal(env.JWT_SECRET, undefined);
  assert.equal(env.AWS_ACCESS_KEY_ID, undefined);
  assert.equal(env.APP_THEME, 'dark');
  assert.equal(env.NODE_ENV, 'sandbox');
});

test('inspectCommandSafety and isSafeRelativePath block container escape vectors', () => {
  assert.equal(inspectCommandSafety('node src/index.js').safe, true);
  assert.equal(inspectCommandSafety('cat /var/run/docker.sock').safe, false);
  assert.equal(inspectCommandSafety(':(){ :|:& };:').safe, false);
  assert.equal(inspectCommandSafety('cat /proc/1/environ').safe, false);
  assert.equal(inspectCommandSafety('insmod evil.ko').safe, false);

  assert.equal(isSafeRelativePath('/src/main.js'), true);
  assert.equal(isSafeRelativePath('../../etc/passwd'), false);
  assert.equal(isSafeRelativePath('C:\\Windows\\System32'), false);
  assert.equal(isSafeRelativePath('bad\0name.js'), false);
});

test('PtyManager spawns interactive terminal, streams bidirectional I/O, blocks escapes, and enforces max sessions', async () => {
  const mgr = new PtyManager({ maxSessionsPerWorkspace: 2 });
  const cwd = os.tmpdir();
  let s1;
  let s2;

  try {
    s1 = await mgr.createSession({ workspaceId: 'ws-pty-test', cwd, cols: 100, rows: 30 });
    s2 = await mgr.createSession({ workspaceId: 'ws-pty-test', cwd });

    // Enforces maxSessionsPerWorkspace
    await assert.rejects(
      () => mgr.createSession({ workspaceId: 'ws-pty-test', cwd }),
      /Maximum concurrent terminals/i
    );

    // Resize works safely
    s1.resize(120, 40);
    assert.equal(s1.cols, 120);
    assert.equal(s1.rows, 40);

    // Collect output and send echo command
    let output = '';
    const gotEcho = new Promise((resolve) => {
      s1.on('data', ({ data }) => {
        output += data;
        if (output.includes('PTY_BIDIRECTIONAL_OK')) resolve(true);
      });
    });

    s1.write('echo PTY_BIDIRECTIONAL_OK\r\n');
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timed out waiting for PTY echo. Got: ${output}`)), 4000)
    );
    assert.equal(await Promise.race([gotEcho, timeout]), true);

    // Policy guard blocks dangerous command inside terminal
    let errOut = '';
    const gotBlocked = new Promise((resolve) => {
      s1.on('data', ({ stream, data }) => {
        if (stream === 'stderr') {
          errOut += data;
          if (errOut.includes('Blocked command')) resolve(true);
        }
      });
    });
    s1.write('cat /etc/shadow\r\n');
    assert.equal(
      await Promise.race([
        gotBlocked,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Expected blocked stderr')), 2000)),
      ]),
      true
    );
  } finally {
    mgr.killAll();
  }
});
