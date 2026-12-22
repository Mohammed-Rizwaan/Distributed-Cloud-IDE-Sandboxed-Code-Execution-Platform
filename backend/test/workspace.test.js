import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import mongoose from 'mongoose';

// Force isolated test DB, container/volume scope, and Docker CLI BEFORE importing app/env
process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test';
process.env.CONTAINER_LABEL_SCOPE = 'test';
process.env.HOST = '127.0.0.1';
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest';
process.env.SESSION_SECRET = 'ws-test-session-secret-at-least-32-chars!!';
if (!process.env.DOCKER_BIN) {
  process.env.DOCKER_BIN =
    process.platform === 'win32'
      ? 'C:\\Users\\rizwa\\AppData\\Local\\Programs\\DockerDesktop\\resources\\bin\\docker.exe'
      : 'docker';
}

const { connectDatabase, disconnectDatabase } = await import('../src/config/db.js');
const { createApp } = await import('../src/app.js');
const { attachWebSocketRouter } = await import('../src/ws/wsRouter.js');
const { containerManager, demuxDockerStream } = await import('../src/services/containerManager.js');
const { ptyManager } = await import('../src/services/ptyManager.js');
const {
  normalizeWorkspacePath,
  inferLanguage,
  seedTemplates,
  listTemplates,
} = await import('../src/services/workspaceStore.js');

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

function makeFrame(streamType, text) {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function readNdjsonStream(res) {
  const text = await res.text();
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

test('normalizeWorkspacePath prevents path traversal and normalizes slashes', () => {
  assert.equal(normalizeWorkspacePath('src\\index.js'), '/src/index.js');
  assert.equal(normalizeWorkspacePath('/src/app/index.js'), '/src/app/index.js');
  assert.throws(() => normalizeWorkspacePath('../../etc/passwd'), /traversal/i);
  assert.throws(() => normalizeWorkspacePath('/src/../secret.js'), /traversal/i);
  assert.throws(() => normalizeWorkspacePath(''), /non-empty/i);
});

test('inferLanguage maps common extensions accurately', () => {
  assert.equal(inferLanguage('/src/index.js'), 'javascript');
  assert.equal(inferLanguage('/main.py'), 'python');
  assert.equal(inferLanguage('/main.cpp'), 'cpp');
  assert.equal(inferLanguage('/package.json'), 'json');
  assert.equal(inferLanguage('/unknown.xyz'), 'plaintext');
});

test('demuxDockerStream cleanly separates stdout and stderr frames', () => {
  const combined = Buffer.concat([
    makeFrame(1, 'hello stdout\n'),
    makeFrame(2, 'hello stderr\n'),
    makeFrame(1, 'line 2\n'),
  ]);
  const res = demuxDockerStream(combined);
  assert.equal(res.stdout, 'hello stdout\nline 2\n');
  assert.equal(res.stderr, 'hello stderr\n');
  assert.throws(() => demuxDockerStream(Buffer.from('not-a-valid-header')), /Invalid Docker/i);
});

test('Phase 1 + Phase 2 real MongoDB & Docker suite: volumes, symlink defense, ES modules, Python, npm start, detached-child timeout kill, concurrent Runs, terminal /bin/bash', async () => {
  await connectDatabase();
  await mongoose.connection.db.dropDatabase();
  await seedTemplates();
  await seedTemplates();
  assert.equal((await listTemplates()).length, 4);

  await containerManager.requireDocker();
  await containerManager.ensureSandboxImage();
  await containerManager.cleanupOrphans({ includeVolumes: true });

  const { server, baseUrl, wsUrl } = await startTestServer();
  let wsId = null;

  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ name: 'WsTestUser', email: 'wstest@example.com', password: 'Password123!' }),
  });
  const cookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
  const authedFetch = (url, opts = {}) =>
    fetch(url, {
      ...opts,
      headers: { Origin: 'http://localhost:5173', Cookie: cookie, ...(opts.headers || {}) },
    });

  try {
    // 1. Health check
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.status, 'ok');
    assert.equal(health.database, 'ok');
    assert.equal(health.docker, 'ok');

    // 2. Strict CORS & WebSocket Origin rejection + invalid workspaceId rejection
    const badCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(badCors.status, 403);

    await new Promise((resolve) => {
      const ws = new WebSocket(`${wsUrl}/ws/pty?workspaceId=000000000000000000000000`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      ws.on('unexpected-response', (_req, res) => {
        assert.equal(res.statusCode, 403);
        resolve();
      });
    });

    const badWsStatus = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}/ws/pty?workspaceId=not-an-id`, {
        headers: { Origin: 'http://localhost:5173', Cookie: cookie },
      });
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode);
      });
      ws.on('error', reject);
    });
    assert.equal(badWsStatus, 400);

    // 3. Create workspace & verify file persists across DB reconnect
    const created = await (
      await authedFetch(`${baseUrl}/api/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'phase2-real-ws', templateSlug: 'node-22' }),
      })
    ).json();
    wsId = created.workspace._id;

    await disconnectDatabase();
    await connectDatabase();
    const afterRestart = await (await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`)).json();
    assert.ok(afterRestart.files.some((f) => f.path === '/src/index.js'));

    // 4. Start container & confirm Docker named volume (NOT host bind mount)
    const start1 = await (
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/container/start`, { method: 'POST' })
    ).json();
    const containerId = start1.environment.containerId;
    const volumeName = start1.environment.volumeName;
    assert.ok(volumeName.startsWith('cloudide-ws-test-'));

    const inspectInfo = (await containerManager.dockerRequest('GET', `/containers/${containerId}/json`)).data;
    assert.equal(inspectInfo.Config.User, '1001:1001');
    assert.equal(inspectInfo.HostConfig.NetworkMode, 'none');
    assert.equal(inspectInfo.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(inspectInfo.HostConfig.CapDrop, ['ALL']);
    assert.equal(inspectInfo.Mounts[0].Type, 'volume');
    assert.equal(inspectInfo.Mounts[0].Destination, '/workspace');

    // 5. Starter Node ES module prints greeting
    const nodeRunEvents = await readNdjsonStream(
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/src/index.js' }),
      })
    );
    const nodeOut = nodeRunEvents.filter((e) => e.type === 'stdout').map((e) => e.data).join('');
    const nodeErr = nodeRunEvents.filter((e) => e.type === 'stderr').map((e) => e.data).join('');
    const nodeDone = nodeRunEvents.find((e) => e.type === 'done');
    assert.equal(nodeDone.exitCode, 0, `node stderr: ${nodeErr}\nnode stdout: ${nodeOut}`);
    assert.match(nodeOut, /Hello from Cloud IDE!/);

    // 6. package.json runs `npm start`
    const npmEvents = await readNdjsonStream(
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/package.json' }),
      })
    );
    const npmErr = npmEvents.filter((e) => e.type === 'stderr').map((e) => e.data).join('');
    assert.equal(npmEvents.find((e) => e.type === 'done').exitCode, 0, `npm stderr: ${npmErr}`);
    assert.match(
      npmEvents.filter((e) => e.type === 'stdout').map((e) => e.data).join(''),
      /Hello from Cloud IDE!/
    );

    // 7. Python file runs
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/hello.py',
        type: 'file',
        content: 'import sys\nprint("PY_STDOUT_OK")\nprint("PY_STDERR_OK", file=sys.stderr)\n',
      }),
    });
    const pyEvents = await readNdjsonStream(
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/hello.py' }),
      })
    );
    assert.equal(pyEvents.find((e) => e.type === 'done').exitCode, 0);
    assert.match(pyEvents.filter((e) => e.type === 'stdout').map((e) => e.data).join(''), /PY_STDOUT_OK/);
    assert.match(pyEvents.filter((e) => e.type === 'stderr').map((e) => e.data).join(''), /PY_STDERR_OK/);

    // 7b. TypeScript (.ts) and C++ (.cpp) execute cleanly inside hardened containers
    const tsPut = await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/typed.ts',
        type: 'file',
        content: 'const msg: string = "TS_RUN_OK";\nconsole.log(msg);\n',
      }),
    });
    assert.equal(tsPut.status, 200);
    const tsEvents = await readNdjsonStream(
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/typed.ts' }),
      })
    );
    assert.equal(tsEvents.find((e) => e.type === 'done').exitCode, 0);
    assert.match(tsEvents.filter((e) => e.type === 'stdout').map((e) => e.data).join(''), /TS_RUN_OK/);

    const cppPut = await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/hello.cpp',
        type: 'file',
        content: '#include <iostream>\nint main() { std::cout << "CPP_RUN_OK" << std::endl; return 0; }\n',
      }),
    });
    assert.equal(cppPut.status, 200);
    const cppEvents = await readNdjsonStream(
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/hello.cpp' }),
      })
    );
    assert.equal(cppEvents.find((e) => e.type === 'done').exitCode, 0);
    assert.match(cppEvents.filter((e) => e.type === 'stdout').map((e) => e.data).join(''), /CPP_RUN_OK/);

    // 8. Unsupported file types (including .jsx) return 400
    const jsxRes = await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: '/App.jsx' }),
    });
    assert.equal(jsxRes.status, 400);
    assert.match((await jsxRes.json()).error, /Unsupported file type/i);

    // 9. Rename and Delete sync into container volume
    const renRes = await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files/rename`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPath: '/hello.py', newPath: '/renamed.py' }),
    });
    assert.equal(renRes.status, 200);
    const checkRen = await containerManager.execCommand(
      wsId,
      'test -f /workspace/renamed.py && test ! -e /workspace/hello.py && echo RENAMED_OK'
    );
    assert.match(checkRen.stdout, /RENAMED_OK/);

    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files?path=${encodeURIComponent('/renamed.py')}`, {
      method: 'DELETE',
    });
    const checkDel = await containerManager.execCommand(
      wsId,
      'test ! -e /workspace/renamed.py && echo DELETED_OK'
    );
    assert.match(checkDel.stdout, /DELETED_OK/);

    // 10. Symlink attack inside /workspace is blocked when saving from IDE
    await containerManager.execCommand(wsId, 'ln -s /etc/passwd /workspace/evil_link.js');
    const symRes = await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/evil_link.js', type: 'file', content: 'pwned' }),
    });
    assert.equal(symRes.status, 400);
    assert.match((await symRes.json()).error, /symlink/i);
    await containerManager.execCommand(wsId, 'rm -f /workspace/evil_link.js');

    // 11. Detached child + infinite loop: timeout kills BOTH parent and detached child
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/detached_loop.js',
        type: 'file',
        content: `
import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  detached: true,
  stdio: 'ignore',
});
child.unref();
console.log('DETACHED_PID=' + child.pid);
while (true) {}
`,
      }),
    });
    const loopEvents = await readNdjsonStream(
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/detached_loop.js', timeoutMs: 800 }),
      })
    );
    const loopDone = loopEvents.find((e) => e.type === 'done');
    assert.equal(loopDone.timedOut, true);
    assert.equal(loopDone.exitCode, 124);

    // Extract detached PID and confirm it is completely gone inside the container
    const loopStdout = loopEvents.filter((e) => e.type === 'stdout').map((e) => e.data).join('');
    const pidMatch = /DETACHED_PID=(\d+)/.exec(loopStdout);
    assert.ok(pidMatch, `Expected DETACHED_PID in stdout, got: ${loopStdout}`);
    const checkAlive = await containerManager.execCommand(
      wsId,
      `if [ -d /proc/${pidMatch[1]} ]; then cat /proc/${pidMatch[1]}/stat; else echo GONE_OK; fi`
    );
    assert.match(checkAlive.stdout, /GONE_OK|\)\s+Z\s+/, `Detached child ${pidMatch[1]} still alive: ${checkAlive.stdout} ${checkAlive.stderr}`);

    // Next Run still works cleanly
    const afterLoop = await readNdjsonStream(
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/src/index.js' }),
      })
    );
    assert.equal(afterLoop.find((e) => e.type === 'done').exitCode, 0);

    // 12. Two concurrent Runs on same workspace do not interfere
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/fast.js',
        type: 'file',
        content: 'console.log("FAST_RUN_OK");\n',
      }),
    });
    const [rSlow, rFast] = await Promise.all([
      authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/detached_loop.js', timeoutMs: 1200 }),
      }).then(readNdjsonStream),
      new Promise((r) => setTimeout(r, 200))
        .then(() =>
          authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filePath: '/fast.js' }),
          })
        )
        .then(readNdjsonStream),
    ]);
    assert.equal(rSlow.find((e) => e.type === 'done').timedOut, true);
    assert.equal(rFast.find((e) => e.type === 'done').exitCode, 0);
    assert.match(rFast.filter((e) => e.type === 'stdout').map((e) => e.data).join(''), /FAST_RUN_OK/);

    // 13. Host env vars (MONGODB_URI) are NOT visible inside container
    const envCheck = await containerManager.execCommand(wsId, 'printenv MONGODB_URI || echo NOT_VISIBLE');
    assert.match(envCheck.stdout, /NOT_VISIBLE/);

    // 14. Output limit terminates runaway output
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/flood.js',
        type: 'file',
        content: 'while (true) { console.log("A".repeat(1024)); }\n',
      }),
    });
    const floodEvents = await readNdjsonStream(
      await authedFetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/flood.js', maxOutputBytes: 4096, timeoutMs: 5000 }),
      })
    );
    assert.equal(floodEvents.find((e) => e.type === 'done').outputLimitExceeded, true);

    // 15. Real WebSocket /ws/pty via node-pty running `docker exec -it ... /bin/bash`
    const termOutput = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}/ws/pty?workspaceId=${wsId}&cols=80&rows=24`, {
        headers: { Origin: 'http://localhost:5173', Cookie: cookie },
      });
      let acc = '';
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`PTY test timed out. Output so far:\n${acc}`));
      }, 10000);

      ws.on('message', async (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'ready') {
          // Verify idle reaper does NOT kill a container with an active terminal
          const reaped = await containerManager.reapIdleContainers(0);
          assert.equal(reaped, 0, 'Active terminal must protect container from idle reaping');
          ws.send(JSON.stringify({ type: 'input', data: 'hostname; whoami\r' }));
        } else if (msg.type === 'output') {
          acc += msg.data;
          if (acc.includes(containerId.slice(0, 12)) && acc.includes('sandbox')) {
            clearTimeout(timer);
            ws.close();
            resolve(acc);
          }
        } else if (msg.type === 'error') {
          clearTimeout(timer);
          ws.close();
          reject(new Error(msg.error));
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.match(termOutput, new RegExp(containerId.slice(0, 12)));
    assert.match(termOutput, /sandbox/);

    // 16. Deleting workspace removes its container AND its Docker volume
    const delWsRes = await authedFetch(`${baseUrl}/api/workspaces/${wsId}`, { method: 'DELETE' });
    assert.equal(delWsRes.status, 200);
    const volCheck = await containerManager.dockerRequest('GET', `/volumes/${encodeURIComponent(volumeName)}`);
    assert.equal(volCheck.status, 404, 'Docker volume must be removed when workspace is deleted');
    wsId = null;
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
