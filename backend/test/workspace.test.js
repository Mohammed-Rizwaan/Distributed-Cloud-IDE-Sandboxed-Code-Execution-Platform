import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import mongoose from 'mongoose';

// Force isolated test DB and container label scope BEFORE importing app/env
process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test';
process.env.CONTAINER_LABEL_SCOPE = 'test';
process.env.HOST = '127.0.0.1';
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest';

const { connectDatabase, disconnectDatabase } = await import('../src/config/db.js');
const { createApp } = await import('../src/app.js');
const { attachWebSocketRouter } = await import('../src/ws/wsRouter.js');
const { containerManager, demuxDockerStream } = await import('../src/services/containerManager.js');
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
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}`, wsUrl: `ws://127.0.0.1:${addr.port}` });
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

test('Real MongoDB + Docker integration: health, origin checks, persistence across restart, 1 container/workspace, Phase 2 guards', async () => {
  await connectDatabase();
  await mongoose.connection.db.dropDatabase();
  await seedTemplates();
  await seedTemplates(); // Verify idempotency
  const templates = await listTemplates();
  assert.equal(templates.length, 4);

  await containerManager.requireDocker();
  await containerManager.ensureSandboxImage();
  await containerManager.cleanupOrphans();

  const { server, baseUrl, wsUrl } = await startTestServer();
  let wsId = null;

  try {
    // 1. Health endpoint checks real MongoDB & Docker
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.database, 'ok');
    assert.equal(health.docker, 'ok');

    // 2. Strict CORS Origin rejection
    const badCorsRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(badCorsRes.status, 403);
    const badCorsBody = await badCorsRes.json();
    assert.ok(!badCorsBody.stack, 'Error response must not include stack trace');

    // 3. Strict WebSocket Origin rejection
    await new Promise((resolve) => {
      const ws = new WebSocket(`${wsUrl}/ws/pty`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      ws.on('unexpected-response', (_req, res) => {
        assert.equal(res.statusCode, 403);
        resolve();
      });
      ws.on('open', () => {
        ws.close();
        assert.fail('Disallowed Origin should have been rejected');
      });
    });

    // 4. Allowed Origin on /ws/pty returns Phase 2 message (no host shell)
    const ptyMsg = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsUrl}/ws/pty`, {
        headers: { Origin: 'http://localhost:5173' },
      });
      ws.on('message', (data) => {
        resolve(JSON.parse(data.toString('utf8')));
        ws.close();
      });
      ws.on('error', reject);
    });
    assert.equal(ptyMsg.type, 'error');
    assert.match(ptyMsg.error, /Phase 2/i);

    // 5. Create workspace and upsert a file
    const createRes = await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'test-real-ws', templateSlug: 'node-22' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    wsId = created.workspace._id;

    const putRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/src/persist.js',
        type: 'file',
        content: 'console.log("PERSISTED_MARKER");\n',
      }),
    });
    assert.equal(putRes.status, 200);

    // 6. Simulate backend restart: disconnect & reconnect MongoDB
    await disconnectDatabase();
    await connectDatabase();
    const afterRestartRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/files`);
    assert.equal(afterRestartRes.status, 200);
    const afterRestart = await afterRestartRes.json();
    const persistedFile = afterRestart.files.find((f) => f.path === '/src/persist.js');
    assert.ok(persistedFile);
    assert.equal(persistedFile.content, 'console.log("PERSISTED_MARKER");\n');

    // 7. POST /run is disabled until Phase 2
    const runRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'node src/persist.js' }),
    });
    assert.equal(runRes.status, 503);
    const runBody = await runRes.json();
    assert.match(runBody.error, /Phase 2/i);

    // 8. Starting container creates exactly 1 container labeled scope=test
    const start1 = await fetch(`${baseUrl}/api/workspaces/${wsId}/container/start`, {
      method: 'POST',
    });
    assert.equal(start1.status, 200);
    const env1 = (await start1.json()).environment;

    const start2 = await fetch(`${baseUrl}/api/workspaces/${wsId}/container/start`, {
      method: 'POST',
    });
    assert.equal(start2.status, 200);
    const env2 = (await start2.json()).environment;
    assert.equal(env1.containerId, env2.containerId, 'Must reuse single container per workspace');

    const managed = await containerManager.listManagedContainers({ workspaceId: wsId, all: false });
    assert.equal(managed.length, 1);
    assert.equal(managed[0].Labels['cloudide.scope'], 'test');

    // 9. Verify multiplexed exec inside the real container (stdout & stderr separated)
    const execRes = await containerManager.execCommand(
      wsId,
      'echo OUT_OK; echo ERR_OK >&2; id -u'
    );
    assert.equal(execRes.mode, 'docker');
    assert.equal(execRes.exitCode, 0);
    assert.match(execRes.stdout, /OUT_OK/);
    assert.match(execRes.stdout, /1001/); // Non-root UID (sandbox)
    assert.match(execRes.stderr, /ERR_OK/);

    // 10. Verify orphan cleanup removes ONLY scope=test containers
    const removed = await containerManager.cleanupOrphans();
    assert.ok(removed >= 1);
    const remaining = await containerManager.listManagedContainers({ all: true });
    assert.equal(remaining.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await containerManager.cleanupOrphans().catch(() => {});
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase().catch(() => {});
    }
    await disconnectDatabase().catch(() => {});
  }
});
