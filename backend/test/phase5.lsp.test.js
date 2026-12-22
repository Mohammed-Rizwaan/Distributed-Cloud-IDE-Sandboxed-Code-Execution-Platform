import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import mongoose from 'mongoose';

process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test';
process.env.CONTAINER_LABEL_SCOPE = 'test';
process.env.HOST = '127.0.0.1';
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest';
process.env.SESSION_SECRET = 'phase5-test-session-secret-at-least-32-chars!!';

const { connectDatabase, disconnectDatabase } = await import('../src/config/db.js');
const { createApp } = await import('../src/app.js');
const { attachWebSocketRouter } = await import('../src/ws/wsRouter.js');
const { containerManager } = await import('../src/services/containerManager.js');
const { seedTemplates } = await import('../src/services/workspaceStore.js');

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

function createJsonRpcWsClient(url, cookie = '') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { Origin: 'http://localhost:5173', ...(cookie ? { Cookie: cookie } : {}) },
    });
    let nextId = 1;
    const pending = new Map();
    const diagWaiters = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      } else if (msg.method === 'textDocument/publishDiagnostics') {
        for (let i = diagWaiters.length - 1; i >= 0; i--) {
          const w = diagWaiters[i];
          if (w.uri === msg.params?.uri && w.predicate(msg.params?.diagnostics || [])) {
            diagWaiters.splice(i, 1);
            clearTimeout(w.timer);
            w.res(msg.params?.diagnostics || []);
          }
        }
      }
    });

    ws.on('open', () => {
      resolve({
        ws,
        request(method, params, timeoutMs = 15000) {
          return new Promise((res, rej) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`LSP request "${method}" timed out`));
            }, timeoutMs);
            pending.set(id, {
              res: (v) => { clearTimeout(timer); res(v); },
              rej: (e) => { clearTimeout(timer); rej(e); },
            });
            ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
          });
        },
        notify(method, params) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
        },
        waitDiagnostics(uri, predicate, timeoutMs = 15000) {
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error(`Timed out waiting for diagnostics on ${uri}`));
            }, timeoutMs);
            diagWaiters.push({ uri, predicate, res, timer });
          });
        },
        close() {
          return new Promise((r) => {
            if (ws.readyState === WebSocket.CLOSED) return r();
            ws.once('close', r);
            ws.close();
          });
        },
      });
    });

    ws.on('error', reject);
  });
}

test('Phase 5 real containerized LSPs: TS 6.0.3 cross-file import completion, diagnostics, Pyright, crash restart, read-only /workspace, memory stats, cleanup', async () => {
  await connectDatabase();
  await mongoose.connection.db.dropDatabase();
  await seedTemplates();
  await containerManager.requireDocker();
  await containerManager.ensureSandboxImage();
  await containerManager.cleanupOrphans({ includeVolumes: true });

  const { server, baseUrl, wsUrl } = await startTestServer();
  const report = {};
  let tsClient = null;
  let pyClient = null;

  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ name: 'LspUser', email: 'lsp@example.com', password: 'Password123!' }),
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
          body: JSON.stringify({ name: 'lsp-real-ws', templateSlug: 'node-22' }),
        })
      ).json()
    ).workspace;
    const wsId = wsDoc._id;

    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/container/start`, { method: 'POST' });

    // Add a brand-new exported function to /src/utils.js (do NOT add any hidden config files)
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/src/utils.js',
        type: 'file',
        content: `export function greet(target) {\n  return \`Hello from \${target}!\`;\n}\n\nexport function phase5MagicHelper(n) {\n  return n * 42;\n}\n`,
      }),
    });

    // 1. Connect real typescript-language-server over /ws/lsp
    tsClient = await createJsonRpcWsClient(
      `${wsUrl}/ws/lsp?workspaceId=${wsId}&language=javascript`,
      cookie
    );
    const initRes = await tsClient.request('initialize', {
      processId: null,
      rootUri: 'file:///workspace',
      capabilities: {
        textDocument: {
          completion: { completionItem: { snippetSupport: false } },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          publishDiagnostics: {},
        },
      },
    });
    assert.ok(initRes.capabilities.completionProvider);
    tsClient.notify('initialized', {});

    // Verify /workspace is mounted READ-ONLY inside the LSP container
    const lspContainers = await containerManager.listManagedContainers({
      workspaceId: wsId,
      role: 'lsp',
      all: false,
    });
    assert.equal(lspContainers.length, 1);
    const tsLspContainerId = lspContainers[0].Id;
    const lspInspect = (
      await containerManager.dockerRequest('GET', `/containers/${tsLspContainerId}/json`)
    ).data;
    const wsMount = lspInspect.Mounts.find((m) => m.Destination === '/workspace');
    assert.equal(wsMount.RW, false, 'LSP container must mount /workspace READ-ONLY');

    // 2. Test completion inside `import {  } from './utils.js'`
    const indexUri = 'file:///workspace/src/index.js';
    const importText = "import {  } from './utils.js';\n";
    tsClient.notify('textDocument/didOpen', {
      textDocument: { uri: indexUri, languageId: 'javascript', version: 1, text: importText },
    });

    // Wait briefly for TS project indexing, then request completion inside `{ | }` (col 9)
    let labels = [];
    for (let attempt = 0; attempt < 25; attempt++) {
      const compRes = await tsClient.request('textDocument/completion', {
        textDocument: { uri: indexUri },
        position: { line: 0, character: 9 },
      }, 25000);
      const items = Array.isArray(compRes) ? compRes : (compRes?.items || []);
      labels = items.map((i) => i.label);
      if (labels.includes('phase5MagicHelper')) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(
      labels.includes('phase5MagicHelper'),
      `Expected phase5MagicHelper in import completion, got: ${labels.slice(0, 20).join(', ')}`
    );
    report.tsImportCompletion = { found: 'phase5MagicHelper', totalSuggestions: labels.length };

    // 3. Syntax error appears in publishDiagnostics and disappears when fixed
    const errPromise = tsClient.waitDiagnostics(indexUri, (d) => d.length > 0);
    tsClient.notify('textDocument/didChange', {
      textDocument: { uri: indexUri, version: 2 },
      contentChanges: [{ text: 'const broken = (;\n' }],
    });
    const diagsWithError = await errPromise;
    assert.ok(diagsWithError.length > 0);

    const fixPromise = tsClient.waitDiagnostics(indexUri, (d) => d.length === 0);
    tsClient.notify('textDocument/didChange', {
      textDocument: { uri: indexUri, version: 3 },
      contentChanges: [{ text: "import { phase5MagicHelper } from './utils.js';\nconsole.log(phase5MagicHelper(1));\n" }],
    });
    await fixPromise;
    report.tsDiagnostics = { errorCount: diagsWithError.length, clearedAfterFix: true };

    // 4. Crash restart test: kill typescript-language-server inside LSP container, verify initialize + didOpen replay works!
    await containerManager._execStreamInternal(tsLspContainerId, [
      'sh',
      '-c',
      'pkill -f typescript-language-server || true',
    ]);
    await new Promise((r) => setTimeout(r, 1200));

    // Request completion again after restart — must succeed without re-sending didOpen from client!
    let labelsAfterRestart = [];
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const compAfter = await tsClient.request(
          'textDocument/completion',
          {
            textDocument: { uri: indexUri },
            position: { line: 1, character: 12 },
          },
          5000
        );
        const items = Array.isArray(compAfter) ? compAfter : (compAfter?.items || []);
        labelsAfterRestart = items.map((i) => i.label);
        if (labelsAfterRestart.includes('phase5MagicHelper')) break;
      } catch {
        // Wait for restart replay
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    assert.ok(
      labelsAfterRestart.includes('phase5MagicHelper'),
      `Expected phase5MagicHelper after LSP crash restart, got: ${labelsAfterRestart.slice(0, 15).join(', ')}`
    );
    report.tsCrashRestart = { replayedDidOpen: true, foundAfterRestart: 'phase5MagicHelper' };

    // Measure TS LSP memory usage
    report.tsLspMemory = await containerManager.getContainerMemoryStats(tsLspContainerId);

    // 5. Disconnect TS LSP client -> 0 TS LSP containers remain
    await tsClient.close();
    await new Promise((r) => setTimeout(r, 600));
    const tsRemaining = await containerManager.listManagedContainers({ role: 'lsp', all: true });
    assert.equal(tsRemaining.length, 0, 'Closing browser/WS must remove LSP container');

    // 6. Connect real pyright-langserver for Python completions and errors
    await authedFetch(`${baseUrl}/api/workspaces/${wsId}/files`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: '/app.py',
        type: 'file',
        content: 'def py_magic_fn(x: int) -> int:\n    return x + 1\n\nresult = py_magic_fn("wrong_type")\n',
      }),
    });

    pyClient = await createJsonRpcWsClient(
      `${wsUrl}/ws/lsp?workspaceId=${wsId}&language=python`,
      cookie
    );
    await pyClient.request('initialize', {
      processId: null,
      rootUri: 'file:///workspace',
      capabilities: {
        textDocument: {
          completion: { completionItem: { snippetSupport: false } },
          publishDiagnostics: {},
        },
      },
    });
    pyClient.notify('initialized', {});

    const pyUri = 'file:///workspace/app.py';
    const pyErrPromise = pyClient.waitDiagnostics(pyUri, (d) => d.length > 0, 25000);
    pyClient.notify('textDocument/didOpen', {
      textDocument: {
        uri: pyUri,
        languageId: 'python',
        version: 1,
        text: 'def py_magic_fn(x: int) -> int:\n    return x + 1\n\nresult = py_magic_fn("wrong_type")\n',
      },
    });
    const pyDiags = await pyErrPromise;
    assert.ok(pyDiags.length > 0, 'Pyright should report a type error for str passed to int param');

    const pyComp = await pyClient.request('textDocument/completion', {
      textDocument: { uri: pyUri },
      position: { line: 3, character: 12 },
    });
    const pyLabels = (Array.isArray(pyComp) ? pyComp : (pyComp?.items || [])).map((i) => i.label);
    assert.ok(pyLabels.includes('py_magic_fn'), `Expected py_magic_fn in Python completion, got: ${pyLabels.slice(0, 15).join(', ')}`);

    const pyContainers = await containerManager.listManagedContainers({ role: 'lsp', all: false });
    assert.equal(pyContainers.length, 1);
    report.pyright = {
      typeErrorMessage: pyDiags[0].message,
      completionFound: 'py_magic_fn',
      memory: await containerManager.getContainerMemoryStats(pyContainers[0].Id),
    };

    await pyClient.close();
    await new Promise((r) => setTimeout(r, 600));
    const lspFinal = await containerManager.listManagedContainers({ role: 'lsp', all: true });
    assert.equal(lspFinal.length, 0, 'Closing Python LSP WS must leave 0 LSP containers');

    console.log('PHASE5_REPORT=' + JSON.stringify(report, null, 2));
  } finally {
    if (tsClient) await tsClient.close().catch(() => {});
    if (pyClient) await pyClient.close().catch(() => {});
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await containerManager.cleanupOrphans({ includeVolumes: true }).catch(() => {});
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase().catch(() => {});
    }
    await disconnectDatabase().catch(() => {});
  }
});
