import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import mongoose from 'mongoose';
import WebSocket from 'ws';

process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test';
process.env.CONTAINER_LABEL_SCOPE = 'test';
process.env.HOST = '127.0.0.1';
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest';
process.env.SESSION_SECRET = 'phase4-test-session-secret-at-least-32-chars!!';
process.env.AUTH_RATE_LIMIT_MAX = '6';
process.env.MAX_CONTAINERS_PER_USER = '2';

const { connectDatabase, disconnectDatabase } = await import('../src/config/db.js');
const { containerManager } = await import('../src/services/containerManager.js');
const { seedTemplates } = await import('../src/services/workspaceStore.js');
const { createApp } = await import('../src/app.js');
const { attachWebSocketRouter } = await import('../src/ws/wsRouter.js');
const { User } = await import('../src/models/User.js');
const { Session } = await import('../src/models/Session.js');
const { createUserSession, encodeSignedSession } = await import('../src/services/authService.js');

function extractCookie(res) {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = /cloudide_sid=([^;]+)/.exec(setCookie);
  return { rawHeader: setCookie, cookiePair: match ? `cloudide_sid=${match[1]}` : '' };
}

async function wsExpectRejection(url, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const finish = (v) => {
      if (!settled) { settled = true; resolve(v); }
    };
    ws.on('unexpected-response', (_req, res) => {
      finish({ rejected: true, status: res.statusCode });
    });
    ws.on('open', () => {
      ws.close();
      reject(new Error(`Expected WebSocket rejection for ${url}, but it opened`));
    });
    ws.on('error', (err) => finish({ rejected: true, error: err.message }));
  });
}

test('Phase 4 real auth, ownership, collaborator invite/remove, session revocation, rate limit, and container eviction', async () => {
  await connectDatabase();
  await mongoose.connection.db.dropDatabase();
  await seedTemplates();
  await containerManager.requireDocker();
  await containerManager.ensureSandboxImage();
  await containerManager.cleanupOrphans({ includeVolumes: true });

  const app = createApp();
  const server = http.createServer(app);
  attachWebSocketRouter(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;
  const origin = 'http://localhost:5173';

  try {
    // 1. Register User A & User B (verify bcrypt hash & httpOnly SameSite cookie)
    const regA = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ name: 'Alice', email: 'alice@example.com', password: 'Password123!' }),
    });
    assert.equal(regA.status, 201);
    const cookieA = extractCookie(regA);
    assert.ok(cookieA.cookiePair, 'Session cookie must be set');
    assert.match(cookieA.rawHeader, /HttpOnly/i);
    assert.match(cookieA.rawHeader, /SameSite=Lax/i);
    const userA = (await regA.json()).user;

    const dbUserA = await User.findById(userA.id).lean();
    assert.match(dbUserA.passwordHash, /^\$2[aby]\$/);
    assert.notEqual(dbUserA.passwordHash, 'Password123!');

    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ name: 'Bob', email: 'bob@example.com', password: 'Password123!' }),
    });
    assert.equal(regB.status, 201);
    const cookieB = extractCookie(regB);
    const userB = (await regB.json()).user;

    // 2. User A creates workspace (ignores forged ownerId in body)
    const createRes = await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieA.cookiePair },
      body: JSON.stringify({ name: 'alice-ws', templateSlug: 'node-22', ownerId: userB.id }),
    });
    assert.equal(createRes.status, 201);
    const wsA = (await createRes.json()).workspace;
    assert.equal(wsA.ownerId, userA.id);
    const wsId = wsA._id;

    // 3. Logged-out user is refused everywhere (REST + all 3 WebSockets)
    assert.equal((await fetch(`${baseUrl}/api/auth/me`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/workspaces`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/workspaces/${wsId}`)).status, 401);
    assert.equal(
      (await wsExpectRejection(`${wsBase}/ws/pty?workspaceId=${wsId}`, { Origin: origin })).status,
      401
    );
    assert.equal(
      (await wsExpectRejection(`${wsBase}/ws/lsp?workspaceId=${wsId}&language=javascript`, { Origin: origin })).status,
      401
    );
    assert.equal(
      (await wsExpectRejection(`${wsBase}/ws/yjs?workspaceId=${wsId}&path=/src/index.js`, { Origin: origin })).status,
      401
    );

    // 4. Cross-site Origin is blocked
    const csrfRes = await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: cookieA.cookiePair },
      body: JSON.stringify({ name: 'evil-ws' }),
    });
    assert.equal(csrfRes.status, 403);

    // 5. User B cannot list, read, edit, run, delete, rename, or WS-connect to User A's workspace
    const listB = await (await fetch(`${baseUrl}/api/workspaces`, { headers: { Cookie: cookieB.cookiePair } })).json();
    assert.equal(listB.workspaces.length, 0);
    assert.equal((await fetch(`${baseUrl}/api/workspaces/${wsId}`, { headers: { Cookie: cookieB.cookiePair } })).status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieB.cookiePair },
        body: JSON.stringify({ path: '/src/hack.js', type: 'file', content: 'x' }),
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieB.cookiePair },
        body: JSON.stringify({ filePath: '/src/index.js' }),
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${wsId}`, {
        method: 'DELETE',
        headers: { Origin: origin, Cookie: cookieB.cookiePair },
      })).status,
      403
    );
    assert.equal(
      (await wsExpectRejection(`${wsBase}/ws/pty?workspaceId=${wsId}`, { Origin: origin, Cookie: cookieB.cookiePair })).status,
      403
    );
    assert.equal(
      (await wsExpectRejection(`${wsBase}/ws/lsp?workspaceId=${wsId}&language=javascript`, { Origin: origin, Cookie: cookieB.cookiePair })).status,
      403
    );
    assert.equal(
      (await wsExpectRejection(`${wsBase}/ws/yjs?workspaceId=${wsId}&path=/src/index.js`, { Origin: origin, Cookie: cookieB.cookiePair })).status,
      403
    );

    // 6. Owner invites User B -> Bob can view, edit, run, and use terminal, but CANNOT rename, delete, or manage collaborators
    const invRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/collaborators`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieA.cookiePair },
      body: JSON.stringify({ email: 'bob@example.com' }),
    });
    assert.equal(invRes.status, 201);

    assert.equal((await fetch(`${baseUrl}/api/workspaces/${wsId}`, { headers: { Cookie: cookieB.cookiePair } })).status, 200);
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieB.cookiePair },
        body: JSON.stringify({ path: '/src/collab.js', type: 'file', content: 'console.log("BOB_OK");\n' }),
      })).status,
      200
    );
    const bobRun = await fetch(`${baseUrl}/api/workspaces/${wsId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieB.cookiePair },
      body: JSON.stringify({ filePath: '/src/collab.js' }),
    });
    assert.equal(bobRun.status, 200);
    assert.match(await bobRun.text(), /BOB_OK/);

    // Bob forbidden from owner-only actions
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${wsId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieB.cookiePair },
        body: JSON.stringify({ name: 'hijacked' }),
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${wsId}`, {
        method: 'DELETE',
        headers: { Origin: origin, Cookie: cookieB.cookiePair },
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${wsId}/collaborators`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieB.cookiePair },
        body: JSON.stringify({ email: 'alice@example.com' }),
      })).status,
      403
    );

    // Bob opens a terminal WebSocket; removing Bob closes it immediately with 4003
    const bobWsClosed = new Promise((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/pty?workspaceId=${wsId}`, {
        headers: { Origin: origin, Cookie: cookieB.cookiePair },
      });
      ws.on('message', async (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'ready') {
          await fetch(`${baseUrl}/api/workspaces/${wsId}/collaborators/${userB.id}`, {
            method: 'DELETE',
            headers: { Origin: origin, Cookie: cookieA.cookiePair },
          });
        }
      });
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(await bobWsClosed, 4003);
    assert.equal((await fetch(`${baseUrl}/api/workspaces/${wsId}`, { headers: { Cookie: cookieB.cookiePair } })).status, 403);

    // 7. Owner CAN rename workspace
    const renRes = await fetch(`${baseUrl}/api/workspaces/${wsId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieA.cookiePair },
      body: JSON.stringify({ name: 'alice-renamed' }),
    });
    assert.equal(renRes.status, 200);
    assert.equal((await renRes.json()).workspace.name, 'alice-renamed');

    // 8. Per-user container limit (2): creating & starting 3rd workspace evicts oldest idle container instead of locking user out
    const ws2 = (await (await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieA.cookiePair },
      body: JSON.stringify({ name: 'alice-ws-2', templateSlug: 'node-22' }),
    })).json()).workspace;
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${ws2._id}/container/start`, {
        method: 'POST',
        headers: { Origin: origin, Cookie: cookieA.cookiePair },
      })).status,
      200
    );
    const ws3 = (await (await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookieA.cookiePair },
      body: JSON.stringify({ name: 'alice-ws-3', templateSlug: 'node-22' }),
    })).json()).workspace;
    assert.equal(
      (await fetch(`${baseUrl}/api/workspaces/${ws3._id}/container/start`, {
        method: 'POST',
        headers: { Origin: origin, Cookie: cookieA.cookiePair },
      })).status,
      200
    );
    // Oldest idle (wsA) was evicted
    assert.equal(containerManager.getEnvironment(wsId), null);

    // 9. Logout invalidates session on server & closes open WebSocket
    const aliceWsClosed = new Promise((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/yjs?workspaceId=${ws3._id}&path=/src/index.js`, {
        headers: { Origin: origin, Cookie: cookieA.cookiePair },
      });
      ws.on('open', async () => {
        await fetch(`${baseUrl}/api/auth/logout`, {
          method: 'POST',
          headers: { Origin: origin, Cookie: cookieA.cookiePair },
        });
      });
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(await aliceWsClosed, 4001);
    assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookieA.cookiePair } })).status, 401);

    // 10. Short-lived session expiry closes open WebSocket
    const shortSess = await createUserSession(userA.id, 1500);
    const shortCookie = `cloudide_sid=${shortSess.token}`;
    const expiredWsClosed = new Promise((resolve) => {
      const ws = new WebSocket(`${wsBase}/ws/yjs?workspaceId=${ws3._id}&path=/src/index.js`, {
        headers: { Origin: origin, Cookie: shortCookie },
      });
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(await expiredWsClosed, 4001);

    // 11. Rate limit on /api/auth/login ignores spoofed X-Forwarded-For when TRUST_PROXY is false
    let got429 = false;
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          'X-Forwarded-For': `198.51.100.${i + 1}`,
        },
        body: JSON.stringify({ email: 'alice@example.com', password: 'wrong' }),
      });
      if (r.status === 429) { got429 = true; break; }
    }
    assert.equal(got429, true, 'Login rate limit must trigger even with spoofed X-Forwarded-For');
  } finally {
    await new Promise((r) => server.close(r));
    await containerManager.cleanupOrphans({ includeVolumes: true }).catch(() => {});
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase().catch(() => {});
    }
    await disconnectDatabase().catch(() => {});
  }
});
