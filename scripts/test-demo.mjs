import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEMO_PORT = 4098;
const BASE = `http://127.0.0.1:${DEMO_PORT}`;

const child = spawn(process.execPath, ['src/server.js'], {
  cwd: path.join(ROOT, 'backend'),
  env: {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(DEMO_PORT),
    MONGODB_URI: process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test',
    CONTAINER_LABEL_SCOPE: 'test',
    CORS_ORIGIN: 'http://127.0.0.1:5173',
    SESSION_SECRET: 'demo-test-session-secret-at-least-32-chars!!',
    RUNNER_URL: '',
    RUNNER_TOKEN: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Demo backend did not become healthy');
}

let wsId = null;
let cookie = '';
try {
  const h = await waitHealth();
  assert.equal(h.status, 'ok');
  console.log('[demo] 1/4 Health OK:', JSON.stringify(h));

  const email = `demo-${Date.now()}@example.com`;
  const regRes = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' },
    body: JSON.stringify({ name: 'Demo User', email, password: 'Password123!' }),
  });
  assert.equal(regRes.status, 201);
  cookie = (regRes.headers.get('set-cookie') || '').split(';')[0];

  const createRes = await fetch(`${BASE}/api/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173', Cookie: cookie },
    body: JSON.stringify({ name: 'demo-smoke', templateSlug: 'node-22' }),
  });
  assert.equal(createRes.status, 201);
  wsId = (await createRes.json()).workspace._id;
  console.log('[demo] 2/4 Workspace created:', wsId);

  const startRes = await fetch(`${BASE}/api/workspaces/${wsId}/container/start`, {
    method: 'POST',
    headers: { Origin: 'http://127.0.0.1:5173', Cookie: cookie },
  });
  assert.equal(startRes.status, 200);

  const runRes = await fetch(`${BASE}/api/workspaces/${wsId}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173', Cookie: cookie },
    body: JSON.stringify({ filePath: '/src/index.js' }),
  });
  const text = await runRes.text();
  assert.match(text, /Hello from Cloud IDE!/);
  console.log('[demo] 3/4 Container Run OK (Hello from Cloud IDE!)');

  await fetch(`${BASE}/api/workspaces/${wsId}`, {
    method: 'DELETE',
    headers: { Origin: 'http://127.0.0.1:5173', Cookie: cookie },
  });
  wsId = null;
  console.log('[demo] 4/4 Cleanup OK — demo smoke passed.');
} finally {
  if (wsId && cookie) {
    await fetch(`${BASE}/api/workspaces/${wsId}`, {
      method: 'DELETE',
      headers: { Origin: 'http://127.0.0.1:5173', Cookie: cookie },
    }).catch(() => {});
  }
  child.kill('SIGTERM');
}
