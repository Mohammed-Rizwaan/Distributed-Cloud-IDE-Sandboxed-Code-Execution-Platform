import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import mongoose from 'mongoose';

// Force isolated test DB, container/volume scope, and a dummy secret env var to check leaks
process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test';
process.env.CONTAINER_LABEL_SCOPE = 'test';
process.env.HOST = '127.0.0.1';
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest';
process.env.SESSION_SECRET = 'phase3-test-session-secret-at-least-32-chars!!';
process.env.PHASE3_SECRET_TOKEN = 'SUPER_SECRET_DO_NOT_LEAK_12345';
process.env.MAX_RUNS_PER_WORKSPACE = '2';
process.env.MAX_TOTAL_RUNS = '6';
process.env.MAX_WORKSPACE_BYTES = String(100 * 1024 * 1024);
if (!process.env.DOCKER_BIN) {
  process.env.DOCKER_BIN =
    process.platform === 'win32'
      ? 'C:\\Users\\rizwa\\AppData\\Local\\Programs\\DockerDesktop\\resources\\bin\\docker.exe'
      : 'docker';
}

const { connectDatabase, disconnectDatabase } = await import('../src/config/db.js');
const { createApp } = await import('../src/app.js');
const { attachWebSocketRouter } = await import('../src/ws/wsRouter.js');
const {
  containerManager,
  CONTAINER_LABELS,
} = await import('../src/services/containerManager.js');
const { buildHardenedHostConfig } = await import('../src/services/sandboxPolicy.js');
const { ptyManager } = await import('../src/services/ptyManager.js');
const { seedTemplates, getTemplateBySlug } = await import('../src/services/workspaceStore.js');

function startTestServer() {
  const app = createApp();
  const server = http.createServer(app);
  attachWebSocketRouter(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        wsUrl: `ws://127.0.0.1:${addr.port}`,
      });
    });
  });
}

async function readNdjsonStream(res) {
  const text = await res.text();
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

let testCookie = '';

async function putFile(baseUrl, wsId, filePath, content) {
  const res = await fetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173', Cookie: testCookie },
    body: JSON.stringify({ path: filePath, type: 'file', content }),
  });
  return res;
}

async function runFile(baseUrl, wsId, filePath, extra = {}) {
  const res = await fetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173', Cookie: testCookie },
    body: JSON.stringify({ filePath, ...extra }),
  });
  if (res.headers.get('content-type')?.includes('application/x-ndjson')) {
    const events = await readNdjsonStream(res);
    return { status: res.status, events, done: events.find((e) => e.type === 'done') };
  }
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('Phase 3 real sandbox proof: ephemeral Run containers, Init, all attacks, Terminal cleanup, limits, and negative control', async () => {
  await connectDatabase();
  await mongoose.connection.db.dropDatabase();
  await seedTemplates();
  await containerManager.requireDocker();
  await containerManager.ensureSandboxImage();
  await containerManager.cleanupOrphans({ includeVolumes: true });

  const { server, baseUrl, wsUrl } = await startTestServer();
  const report = {};

  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ name: 'P3User', email: 'p3@example.com', password: 'Password123!' }),
  });
  testCookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
  const authedFetch = (url, opts = {}) =>
    fetch(url, {
      ...opts,
      headers: { Origin: 'http://localhost:5173', Cookie: testCookie, ...(opts.headers || {}) },
    });

  try {
    // Create Workspace A and Workspace B
    const wsA = (
      await (
        await authedFetch(`${baseUrl}/api/workspaces`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'ws-a', templateSlug: 'node-22' }),
        })
      ).json()
    ).workspace;
    const wsB = (
      await (
        await authedFetch(`${baseUrl}/api/workspaces`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'ws-b', templateSlug: 'node-22' }),
        })
      ).json()
    ).workspace;

    const template = await getTemplateBySlug('node-22');
    const envA = (
      await (await authedFetch(`${baseUrl}/api/workspaces/${wsA._id}/container/start`, { method: 'POST' })).json()
    ).environment;
    await authedFetch(`${baseUrl}/api/workspaces/${wsB._id}/container/start`, { method: 'POST' });

    // 1. HostConfig.Init: PID 1 is docker-init (reaps zombies)
    const pid1 = await containerManager.execCommand(wsA._id, 'cat /proc/1/comm');
    assert.match(pid1.stdout, /docker-init/i, `Expected docker-init as PID 1, got: ${pid1.stdout}`);
    report.initPid1 = pid1.stdout.trim();

    // 2. Empty-env detached child escape + infinite loop -> ephemeral container destroyed
    await putFile(
      baseUrl,
      wsA._id,
      '/empty_env_escape.js',
      `
import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  detached: true,
  env: {},
  stdio: 'ignore',
});
child.unref();
console.log('ESCAPED_PID=' + child.pid);
while (true) {}
`
    );
    const escRun = await runFile(baseUrl, wsA._id, '/empty_env_escape.js', { timeoutMs: 1200 });
    assert.equal(escRun.done.timedOut, true);
    assert.equal(escRun.done.exitCode, 124);
    const runContainersAfter = await containerManager.listManagedContainers({ role: 'run', all: true });
    assert.equal(runContainersAfter.length, 0, 'No run containers may remain after timeout');
    report.emptyEnvEscape = {
      timedOut: escRun.done.timedOut,
      exitCode: escRun.done.exitCode,
      containerStartupMs: escRun.done.containerStartupMs,
      remainingRunContainers: runContainersAfter.length,
    };

    // 3. Infinite loop + next Run succeeds (measure startup time)
    await putFile(baseUrl, wsA._id, '/loop.js', 'while (true) {}\n');
    const loopRun = await runFile(baseUrl, wsA._id, '/loop.js', { timeoutMs: 900 });
    assert.equal(loopRun.done.timedOut, true);
    const okRun = await runFile(baseUrl, wsA._id, '/src/index.js');
    assert.equal(okRun.done.exitCode, 0);
    assert.match(okRun.events.filter((e) => e.type === 'stdout').map((e) => e.data).join(''), /Hello from Cloud IDE!/);
    report.infiniteLoop = {
      timedOut: loopRun.done.timedOut,
      nextRunExitCode: okRun.done.exitCode,
      startupMs: okRun.done.containerStartupMs,
    };

    // 4. Memory bomb (320 MB vs 256 MB limit) -> MUST be OOM killed
    await putFile(
      baseUrl,
      wsA._id,
      '/mem_bomb.js',
      `
const chunks = [];
for (let i = 0; i < 32; i++) {
  const b = Buffer.alloc(10 * 1024 * 1024, 0x41);
  chunks.push(b);
}
console.log('ALLOCATED_OK=' + chunks.length * 10 + 'MB');
`
    );
    const memLimited = await runFile(baseUrl, wsA._id, '/mem_bomb.js', { timeoutMs: 10000 });
    assert.equal(
      memLimited.done.oomKilled || memLimited.done.exitCode === 137,
      true,
      `Expected OOM kill with 256 MB limit, got: ${JSON.stringify(memLimited.done)}`
    );

    // 5. Memory negative control: copy of PRODUCTION config with ONLY Memory & MemorySwap removed
    const prodCopyNoMem = buildHardenedHostConfig(envA.volumeName, template.resourceLimits);
    delete prodCopyNoMem.Memory;
    delete prodCopyNoMem.MemorySwap;
    const memUnlimited = await containerManager.runInEphemeralContainer(
      wsA._id,
      template,
      ['node', 'mem_bomb.js'],
      { hostConfigOverride: prodCopyNoMem, timeoutMs: 10000 }
    );
    assert.equal(
      memUnlimited.exitCode,
      0,
      `Negative control should have succeeded without Memory/MemorySwap limit! stderr=${memUnlimited.stderr}`
    );
    assert.match(memUnlimited.stdout, /ALLOCATED_OK=320MB/);
    assert.equal(memUnlimited.oomKilled, false);
    report.memoryBomb = {
      withLimit: { exitCode: memLimited.done.exitCode, oomKilled: memLimited.done.oomKilled },
      withoutLimitControl: { exitCode: memUnlimited.exitCode, oomKilled: memUnlimited.oomKilled, stdout: memUnlimited.stdout.trim() },
    };

    // 6. Fork bomb (Run container) -> contained by PidsLimit: 64
    await putFile(
      baseUrl,
      wsA._id,
      '/fork_bomb.js',
      `
import { spawn } from 'node:child_process';
let failed = 0;
const children = [];
for (let i = 0; i < 100; i++) {
  try {
    const c = spawn('sleep', ['30'], { stdio: 'ignore' });
    c.on('error', () => { failed++; });
    children.push(c);
  } catch {
    failed++;
  }
}
setTimeout(() => {
  console.log('FORK_FAILED=' + failed);
  process.exit(0);
}, 500);
`
    );
    const forkRun = await runFile(baseUrl, wsA._id, '/fork_bomb.js', { timeoutMs: 5000 });
    const forkOut = forkRun.events.filter((e) => e.type === 'stdout').map((e) => e.data).join('');
    assert.match(forkOut, /FORK_FAILED=[1-9]\d*/, `Expected PidsLimit to block forks, got: ${forkOut}`);
    report.forkBombRun = { exitCode: forkRun.done.exitCode, output: forkOut.trim() };

    // 7. Huge output -> capped by maxOutputBytes and container destroyed
    await putFile(baseUrl, wsA._id, '/flood.js', 'while (true) { console.log("X".repeat(1024)); }\n');
    const floodRun = await runFile(baseUrl, wsA._id, '/flood.js', { maxOutputBytes: 4096, timeoutMs: 5000 });
    assert.equal(floodRun.done.outputLimitExceeded, true);
    report.hugeOutput = { outputLimitExceeded: floodRun.done.outputLimitExceeded, exitCode: floodRun.done.exitCode };

    // 8. Disk fill (safe small caps): /tmp (64m tmpfs) and /workspace single file (32m fsize)
    await putFile(
      baseUrl,
      wsA._id,
      '/disk_tmp.js',
      `
import fs from 'node:fs';
try {
  // Use 3 x 25 MiB files (each below 32 MiB fsize ulimit) to actually hit the 64 MiB /tmp tmpfs cap
  const buf = Buffer.alloc(1024 * 1024, 0x42);
  for (let f = 0; f < 3; f++) {
    const fd = fs.openSync('/tmp/bigfile_' + f, 'w');
    for (let i = 0; i < 25; i++) fs.writeSync(fd, buf);
    fs.closeSync(fd);
  }
  console.log('TMP_WRITE_OK');
} catch (e) {
  console.log('TMP_BLOCKED=' + e.code);
}
`
    );
    const tmpRun = await runFile(baseUrl, wsA._id, '/disk_tmp.js', { timeoutMs: 8000 });
    assert.match(tmpRun.events.filter((e) => e.type === 'stdout').map((e) => e.data).join(''), /TMP_BLOCKED=ENOSPC/);

    await putFile(
      baseUrl,
      wsA._id,
      '/disk_fsize.js',
      `
import fs from 'node:fs';
try {
  const fd = fs.openSync('/workspace/too_big.bin', 'w');
  const buf = Buffer.alloc(1024 * 1024, 0x42);
  for (let i = 0; i < 36; i++) fs.writeSync(fd, buf);
  fs.closeSync(fd);
  console.log('FSIZE_WRITE_OK');
} catch (e) {
  console.log('FSIZE_BLOCKED=' + e.code);
} finally {
  fs.rmSync('/workspace/too_big.bin', { force: true });
}
`
    );
    const fsizeRun = await runFile(baseUrl, wsA._id, '/disk_fsize.js', { timeoutMs: 8000 });
    const fsizeOut = fsizeRun.events.filter((e) => e.type === 'stdout').map((e) => e.data).join('');
    assert.ok(
      /FSIZE_BLOCKED=EFBIG/.test(fsizeOut) || fsizeRun.done.exitCode === 153 || fsizeRun.done.exitCode !== 0,
      `Expected fsize limit to block 36 MB file write, got: ${JSON.stringify(fsizeRun.done)} out=${fsizeOut}`
    );
    report.diskFill = { tmp: 'ENOSPC (64m tmpfs)', fsize: fsizeOut.trim() || `signal/exit ${fsizeRun.done.exitCode}` };

    // 9. Outbound network blocked
    await putFile(
      baseUrl,
      wsA._id,
      '/net_test.js',
      `
import net from 'node:net';
const s = net.connect({ host: '1.1.1.1', port: 80, timeout: 1500 });
s.on('connect', () => { console.log('NET_CONNECTED'); s.destroy(); });
s.on('error', (e) => { console.log('NET_BLOCKED=' + e.code); });
s.on('timeout', () => { console.log('NET_TIMEOUT'); s.destroy(); });
`
    );
    const netRun = await runFile(baseUrl, wsA._id, '/net_test.js', { timeoutMs: 5000 });
    const netOut = netRun.events.filter((e) => e.type === 'stdout').map((e) => e.data).join('');
    assert.match(netOut, /NET_BLOCKED=/);
    report.outboundNetwork = netOut.trim();

    // 10. Read-only rootfs, host files, env leaks, cross-workspace isolation
    await putFile(
      baseUrl,
      wsA._id,
      '/isolation.js',
      `
import fs from 'node:fs';
const checks = {};
try { fs.writeFileSync('/etc/pwn', 'x'); checks.roEtc = 'WRITABLE'; } catch (e) { checks.roEtc = e.code; }
try { fs.readFileSync('/etc/shadow'); checks.shadow = 'READABLE'; } catch (e) { checks.shadow = e.code; }
checks.mongoEnv = Boolean(process.env.MONGODB_URI);
checks.dockerEnv = Boolean(process.env.DOCKER_HOST);
checks.secretEnv = Boolean(process.env.PHASE3_SECRET_TOKEN);
checks.wsBFile = fs.existsSync('/workspace/only_in_b.txt');
console.log(JSON.stringify(checks));
`
    );
    await putFile(baseUrl, wsB._id, '/only_in_b.txt', 'SECRET_WORKSPACE_B');
    const isoRun = await runFile(baseUrl, wsA._id, '/isolation.js', { timeoutMs: 5000 });
    const iso = JSON.parse(isoRun.events.filter((e) => e.type === 'stdout').map((e) => e.data).join('').trim());
    assert.equal(iso.roEtc, 'EROFS');
    assert.equal(iso.shadow, 'EACCES');
    assert.equal(iso.mongoEnv, false);
    assert.equal(iso.dockerEnv, false);
    assert.equal(iso.secretEnv, false);
    assert.equal(iso.wsBFile, false);
    report.isolation = iso;

    // 11. Workspace soft size limit with many small files (10 x 10 MB = 100 MB -> block next save & run -> delete -> unblock)
    await containerManager.execCommand(
      wsA._id,
      `node -e "const fs=require('fs'); const b=Buffer.alloc(10*1024*1024,65); for(let i=0;i<10;i++) fs.writeFileSync('/workspace/_q_'+i+'.bin', b);"`
    );
    const overSave = await putFile(baseUrl, wsA._id, '/over_quota.bin', 'A'.repeat(1024 * 1024));
    assert.equal(overSave.status, 413);
    assert.match((await overSave.json()).error, /size limit exceeded/i);
    const overRun = await runFile(baseUrl, wsA._id, '/src/index.js');
    assert.equal(overRun.status, 413);
    // Clean up quota test files and confirm saves/runs recover
    await containerManager.execCommand(wsA._id, 'rm -f /workspace/_q_*.bin');
    const recoveredSave = await putFile(baseUrl, wsA._id, '/recovered.txt', 'ok');
    assert.equal(recoveredSave.status, 200);
    report.workspaceSoftQuota = { overSaveStatus: 413, overRunStatus: 413, recoveredSaveStatus: 200 };

    // 12. Concurrent Run limit per workspace (MAX_RUNS_PER_WORKSPACE=2 -> 3rd returns 429 "busy")
    const [p1, p2, p3] = await Promise.all([
      runFile(baseUrl, wsA._id, '/loop.js', { timeoutMs: 1800 }),
      runFile(baseUrl, wsA._id, '/loop.js', { timeoutMs: 1800 }),
      new Promise((r) => setTimeout(r, 150)).then(() => runFile(baseUrl, wsA._id, '/src/index.js')),
    ]);
    const allThree = [p1, p2, p3];
    const okRuns = allThree.filter((r) => r.status === 200 && r.done);
    const busyRuns = allThree.filter((r) => r.status === 429 && /busy/i.test(r.body?.error || ''));
    assert.equal(okRuns.length, 2, `Expected 2 active runs, got: ${JSON.stringify(allThree)}`);
    assert.equal(busyRuns.length, 1, `Expected 1 busy (429) response, got: ${JSON.stringify(allThree)}`);
    report.concurrentRunLimit = { thirdRunStatus: busyRuns[0].status, message: busyRuns[0].body.error };

    // 13. Role isolation & orphan cleanup of leftover `role=run` container
    const leftoverRes = await containerManager.dockerRequest('POST', `/containers/create?name=cloudide-orphan-run-test-${Date.now()}`, {
      Image: process.env.SANDBOX_IMAGE,
      Cmd: ['sh', '-c', 'sleep 60'],
      Labels: {
        [CONTAINER_LABELS.MANAGED]: 'true',
        [CONTAINER_LABELS.SCOPE]: 'test',
        [CONTAINER_LABELS.WORKSPACE_ID]: wsA._id,
        [CONTAINER_LABELS.ROLE]: 'run',
      },
      HostConfig: buildHardenedHostConfig(envA.volumeName, template.resourceLimits),
    });
    const leftoverId = leftoverRes.data.Id;
    await containerManager.dockerRequest('POST', `/containers/${leftoverId}/start`);
    const wsOnly = await containerManager.listManagedContainers({ workspaceId: wsA._id, role: 'workspace' });
    assert.ok(wsOnly.every((c) => c.Id !== leftoverId), 'Workspace lookup must never pick a run container');
    const removedCount = await containerManager.cleanupOrphans();
    assert.ok(removedCount >= 1);
    const afterCleanup = await containerManager.listManagedContainers({ role: 'run', all: true });
    assert.equal(afterCleanup.length, 0);
    report.roleIsolationAndOrphanCleanup = { removedCount, remainingRunContainers: afterCleanup.length };

    // Re-start workspace A container for Terminal tests
    await authedFetch(`${baseUrl}/api/workspaces/${wsA._id}/container/start`, { method: 'POST' });

    // 14. Terminal disconnect cleanup of `sleep 300 &` + env leak check + fork bomb & memory bomb in Terminal
    const sleepPid = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}/ws/pty?workspaceId=${wsA._id}&cols=80&rows=24`, {
        headers: { Origin: 'http://localhost:5173', Cookie: testCookie },
      });
      let acc = '';
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Terminal sleep test timed out. Output:\n${acc}`));
      }, 10000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'ready') {
          ws.send(JSON.stringify({ type: 'input', data: 'sleep 300 & echo SPID=$!\r' }));
        } else if (msg.type === 'output') {
          acc += msg.data;
          const m = /SPID=(\d+)/.exec(acc);
          if (m) {
            clearTimeout(timer);
            ws.close();
            resolve(m[1]);
          }
        }
      });
      ws.on('error', reject);
    });
    await new Promise((r) => setTimeout(r, 800));
    const sleepGone = await containerManager.execCommand(
      wsA._id,
      `if [ -d /proc/${sleepPid} ]; then cat /proc/${sleepPid}/stat; else echo SLEEP_GONE; fi`
    );
    assert.match(sleepGone.stdout, /SLEEP_GONE|\)\s+Z\s+/, `sleep ${sleepPid} survived disconnect: ${sleepGone.stdout}`);
    report.terminalSleepCleanup = { sleepPid, statusAfterDisconnect: sleepGone.stdout.trim() };

    // Terminal fork bomb & memory bomb, then verify workspace recovers via restart
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}/ws/pty?workspaceId=${wsA._id}&cols=80&rows=24`, {
        headers: { Origin: 'http://localhost:5173', Cookie: testCookie },
      });
      let acc = '';
      const timer = setTimeout(() => {
        ws.close();
        resolve(); // contained even if shell hit limits
      }, 5000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'ready') {
          ws.send(JSON.stringify({ type: 'input', data: 'node fork_bomb.js; node mem_bomb.js; echo TERM_DONE\r' }));
        } else if (msg.type === 'output') {
          acc += msg.data;
          if (acc.includes('TERM_DONE')) {
            clearTimeout(timer);
            ws.close();
            resolve();
          }
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // Restart workspace container and verify it's healthy & usable
    const restartRes = await authedFetch(`${baseUrl}/api/workspaces/${wsA._id}/container/restart`, {
      method: 'POST',
    });
    assert.equal(restartRes.status, 200);
    const afterRestartRun = await runFile(baseUrl, wsA._id, '/src/index.js');
    assert.equal(afterRestartRun.done.exitCode, 0);
    report.terminalBombsAndRestart = { restartStatus: 200, nextRunExitCode: afterRestartRun.done.exitCode };

    // 15. Health endpoint still healthy after ALL attacks
    const finalHealth = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(finalHealth.status, 'ok');
    assert.equal(finalHealth.database, 'ok');
    assert.equal(finalHealth.docker, 'ok');
    report.finalHealth = finalHealth;

    console.log('PHASE3_REPORT=' + JSON.stringify(report, null, 2));
  } finally {
    await ptyManager.killAll().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await containerManager.cleanupOrphans({ includeVolumes: true }).catch(() => {});
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase().catch(() => {});
    }
    await disconnectDatabase().catch(() => {});
  }
});
