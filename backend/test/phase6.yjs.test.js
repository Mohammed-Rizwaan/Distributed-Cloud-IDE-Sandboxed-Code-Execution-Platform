import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import mongoose from 'mongoose';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test';
process.env.CONTAINER_LABEL_SCOPE = 'test';
process.env.HOST = '127.0.0.1';
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.SESSION_SECRET = 'phase6-test-session-secret-at-least-32-chars!!';

const { connectDatabase, disconnectDatabase } = await import('../src/config/db.js');
const { createApp } = await import('../src/app.js');
const { attachWebSocketRouter } = await import('../src/ws/wsRouter.js');
const { yjsRelay, MSG_SYNC, MSG_CONTROL } = await import('../src/ws/yjsRelay.js');
const { seedTemplates } = await import('../src/services/workspaceStore.js');
const { FileNode } = await import('../src/models/FileNode.js');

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

function createYjsWsClient(url, existingDoc = null, cookie = '') {
  const doc = existingDoc || new Y.Doc();
  const yText = doc.getText('content');
  const controls = [];

  let ws = null;
  let synced = false;
  let syncResolve = null;

  const updateHandler = (update, origin) => {
    if (origin === 'remote') return;
    if (ws?.readyState === WebSocket.OPEN) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      ws.send(encoding.toUint8Array(enc));
    }
  };
  doc.on('update', updateHandler);

  async function connect() {
    synced = false;
    const waitSynced = new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('Yjs initial sync timed out')), 5000);
      syncResolve = () => {
        clearTimeout(timer);
        res();
      };
    });

    await new Promise((resolve, reject) => {
      ws = new WebSocket(url, {
        headers: { Origin: 'http://localhost:5173', ...(cookie ? { Cookie: cookie } : {}) },
      });
      ws.binaryType = 'nodebuffer';
      ws.on('open', () => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeSyncStep1(enc, doc);
        ws.send(encoding.toUint8Array(enc));
        resolve();
      });
      ws.on('message', (raw) => {
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        const decoder = decoding.createDecoder(bytes);
        const encoder = encoding.createEncoder();
        const type = decoding.readVarUint(decoder);
        if (type === MSG_SYNC) {
          encoding.writeVarUint(encoder, MSG_SYNC);
          const syncType = syncProtocol.readSyncMessage(decoder, encoder, doc, 'remote');
          if (encoding.length(encoder) > 1 && ws.readyState === WebSocket.OPEN) {
            ws.send(encoding.toUint8Array(encoder));
          }
          if (!synced && syncType === syncProtocol.messageYjsSyncStep2) {
            synced = true;
            syncResolve?.();
          }
        } else if (type === MSG_CONTROL) {
          controls.push(JSON.parse(decoding.readVarString(decoder)));
        }
      });
      ws.on('error', reject);
    });

    await waitSynced;
  }

  function disconnect() {
    return new Promise((r) => {
      if (!ws || ws.readyState === WebSocket.CLOSED) return r();
      ws.once('close', r);
      ws.close(1000, 'test disconnect');
    });
  }

  return { doc, yText, controls, connect, disconnect, destroy: () => doc.off('update', updateHandler) };
}

test('Phase 6 real Yjs WebSocket collaboration: simultaneous edits, offline merge, restart persistence, REST single source of truth, LF normalization, cancel on delete/rename', async () => {
  await connectDatabase();
  await mongoose.connection.db.dropDatabase();
  await seedTemplates();
  const { server, baseUrl, wsUrl } = await startTestServer();
  const clients = [];

  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ name: 'YjsUser', email: 'yjs@example.com', password: 'Password123!' }),
  });
  const cookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
  const authedFetch = (url, opts = {}) =>
    fetch(url, {
      ...opts,
      headers: { Origin: 'http://localhost:5173', Cookie: cookie, ...(opts.headers || {}) },
    });

  try {
    const wsDoc = (
      await (
        await authedFetch(`${baseUrl}/api/workspaces`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'collab-ws', templateSlug: 'node-22' }),
        })
      ).json()
    ).workspace;
    const wsId = wsDoc._id;

    // 1. Reject bad Origin (403) and missing file (1008)
    await new Promise((resolve) => {
      const bad = new WebSocket(`${wsUrl}/ws/yjs?workspaceId=${wsId}&path=/src/index.js`, {
        headers: { Origin: 'https://evil.example.com', Cookie: cookie },
      });
      bad.on('unexpected-response', (_req, res) => {
        assert.equal(res.statusCode, 403);
        resolve();
      });
    });

    const missingCode = await new Promise((resolve) => {
      const bad = new WebSocket(`${wsUrl}/ws/yjs?workspaceId=${wsId}&path=/nope.js`, {
        headers: { Origin: 'http://localhost:5173', Cookie: cookie },
      });
      bad.on('close', (code) => resolve(code));
    });
    assert.equal(missingCode, 1008);

    // 2. Seed initial file via REST (with CRLF to prove LF normalization)
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/src/shared.js', type: 'file', content: 'line1\r\nline2\r\n' }),
    });

    const yjsUrl = `${wsUrl}/ws/yjs?workspaceId=${wsId}&path=${encodeURIComponent('/src/shared.js')}`;
    const cA = createYjsWsClient(yjsUrl, null, cookie);
    const cB = createYjsWsClient(yjsUrl, null, cookie);
    clients.push(cA, cB);
    await cA.connect();
    await cB.connect();

    assert.equal(cA.yText.toString(), 'line1\nline2\n');
    assert.equal(cB.yText.toString(), 'line1\nline2\n');

    // 3. Simultaneous edits converge to identical text
    cA.doc.transact(() => cA.yText.insert(0, '// A\n'), 'local');
    cB.doc.transact(() => cB.yText.insert(cB.yText.length, '// B\n'), 'local');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(cA.yText.toString(), cB.yText.toString());
    assert.match(cA.yText.toString(), /\/\/ A\n/);
    assert.match(cA.yText.toString(), /\/\/ B\n/);

    // 4. Offline edit merges cleanly on reconnect (zero duplication)
    await cB.disconnect();
    cA.doc.transact(() => cA.yText.insert(cA.yText.length, '// online\n'), 'local');
    cB.doc.transact(() => cB.yText.insert(cB.yText.length, '// offline\n'), 'local');
    await cB.connect();
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(cA.yText.toString(), cB.yText.toString());
    const merged = cA.yText.toString();
    assert.equal((merged.match(/line1/g) || []).length, 1, 'Base text must not duplicate');
    assert.match(merged, /\/\/ online\n/);
    assert.match(merged, /\/\/ offline\n/);

    // 5. Persistence across backend restart (flush, disconnect DB, reconnect, new client)
    await yjsRelay.flushAll();
    await cA.disconnect();
    await cB.disconnect();
    await new Promise((r) => setTimeout(r, 150));
    await disconnectDatabase();
    await connectDatabase();

    const cAfterRestart = createYjsWsClient(yjsUrl, null, cookie);
    clients.push(cAfterRestart);
    await cAfterRestart.connect();
    assert.equal(cAfterRestart.yText.toString(), merged);
    assert.equal((cAfterRestart.yText.toString().match(/line1/g) || []).length, 1);
    await cAfterRestart.disconnect();

    // 6. Single source of truth: save through REST (with CRLF), restart, confirm exact LF text loads with NO duplication
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/src/shared.js', type: 'file', content: 'REST_SAVED_V2\r\nONLY_ONCE\r\n' }),
    });
    await disconnectDatabase();
    await connectDatabase();

    const cAfterRest = createYjsWsClient(yjsUrl, null, cookie);
    clients.push(cAfterRest);
    await cAfterRest.connect();
    assert.equal(cAfterRest.yText.toString(), 'REST_SAVED_V2\nONLY_ONCE\n');

    // 7. Delete cancels pending debounced save so deleted file CANNOT reappear
    cAfterRest.doc.transact(() => cAfterRest.yText.insert(0, '// DO NOT RESURRECT\n'), 'local');
    await new Promise((r) => setTimeout(r, 80));
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files?path=${encodeURIComponent('/src/shared.js')}`, {
      method: 'DELETE',
    });
    await new Promise((r) => setTimeout(r, 750)); // wait past 500ms debounce
    const deletedDoc = await FileNode.findOne({ workspaceId: wsId, path: '/src/shared.js' }).lean();
    assert.equal(deletedDoc, null, 'Deleted file must not reappear after pending debounce timer');
    assert.ok(cAfterRest.controls.some((c) => c.type === 'deleted'));

    // 8. Rename cancels pending save on old path and notifies clients
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/src/old_name.js', type: 'file', content: 'rename me\n' }),
    });
    const oldUrl = `${wsUrl}/ws/yjs?workspaceId=${wsId}&path=${encodeURIComponent('/src/old_name.js')}`;
    const cRen = createYjsWsClient(oldUrl, null, cookie);
    clients.push(cRen);
    await cRen.connect();
    cRen.doc.transact(() => cRen.yText.insert(0, '// pending before rename\n'), 'local');
    await new Promise((r) => setTimeout(r, 80));
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files/rename`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPath: '/src/old_name.js', newPath: '/src/new_name.js' }),
    });
    await new Promise((r) => setTimeout(r, 750));
    const oldDoc = await FileNode.findOne({ workspaceId: wsId, path: '/src/old_name.js' }).lean();
    const newDoc = await FileNode.findOne({ workspaceId: wsId, path: '/src/new_name.js' }).lean();
    assert.equal(oldDoc, null, 'Old renamed path must not reappear');
    assert.ok(newDoc, 'New renamed path must exist');
    assert.ok(cRen.controls.some((c) => c.type === 'renamed' && c.newPath === '/src/new_name.js'));
  } finally {
    for (const c of clients) {
      c.destroy();
      await c.disconnect().catch(() => {});
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase().catch(() => {});
    }
    await disconnectDatabase().catch(() => {});
  }
});
