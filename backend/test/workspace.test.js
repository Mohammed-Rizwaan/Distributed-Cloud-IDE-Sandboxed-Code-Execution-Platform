import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createApp } from '../src/app.js';
import {
  normalizeWorkspacePath,
  inferLanguage,
  seedTemplates,
} from '../src/services/workspaceStore.js';
import { containerManager } from '../src/services/containerManager.js';

/**
 * Dispatches a synthetic HTTP request directly through the Express app
 * without opening a TCP socket, allowing tests to run in strict sandboxes.
 */
function dispatchApp(app, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = urlPath;
    req.originalUrl = urlPath;
    req.headers = { 'content-type': 'application/json' };
    req.body = body || {};
    req.query = {};
    req.socket = { remoteAddress: '127.0.0.1' };
    req.connection = req.socket;

    // Parse query string if present
    const qIdx = urlPath.indexOf('?');
    if (qIdx !== -1) {
      const sp = new URLSearchParams(urlPath.slice(qIdx + 1));
      for (const [k, v] of sp.entries()) req.query[k] = v;
    }

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    const chunks = [];

    res.setHeader = (k, v) => {
      res.headers[k.toLowerCase()] = v;
    };
    res.getHeader = (k) => res.headers[k.toLowerCase()];
    res.removeHeader = (k) => {
      delete res.headers[k.toLowerCase()];
    };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) res.write(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      resolve({ status: res.statusCode, data });
    };
    res.json = (obj) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(obj));
      return res;
    };

    // express.json() reads stream if req._body isn't set; mark pre-parsed
    req._body = true;

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });
  });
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

test('REST API: health, templates, workspace CRUD, file tree, and sandbox execution', async () => {
  await seedTemplates();
  const app = createApp();

  try {
    // 1. Health check
    const healthRes = await dispatchApp(app, 'GET', '/api/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.data.status, 'ok');
    assert.equal(healthRes.data.databaseMode, 'memory');

    // 2. Templates
    const tplRes = await dispatchApp(app, 'GET', '/api/templates');
    assert.equal(tplRes.status, 200);
    assert.ok(tplRes.data.templates.length >= 4);
    assert.ok(tplRes.data.templates.some((t) => t.slug === 'node-22'));

    // 3. Create workspace
    const createRes = await dispatchApp(app, 'POST', '/api/workspaces', {
      name: 'Test Node Workspace',
      templateSlug: 'node-22',
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.workspace.name, 'Test Node Workspace');
    assert.ok(createRes.data.files.some((f) => f.path === '/src/index.js'));

    const wsId = createRes.data.workspace._id;

    // 4. Upsert file
    const putFileRes = await dispatchApp(app, 'PUT', `/api/workspaces/${wsId}/files`, {
      path: '/src/hello.js',
      type: 'file',
      content: 'console.log("SANDBOX_OK");',
    });
    assert.equal(putFileRes.status, 200);
    assert.equal(putFileRes.data.file.language, 'javascript');

    // 5. Reject unsafe file path
    const badPathRes = await dispatchApp(app, 'PUT', `/api/workspaces/${wsId}/files`, {
      path: '../escape.js',
      type: 'file',
      content: 'bad',
    });
    assert.equal(badPathRes.status, 400);

    // 6. Execute code inside ephemeral sandbox
    const runRes = await dispatchApp(app, 'POST', `/api/workspaces/${wsId}/run`, {
      command: 'node src/hello.js',
    });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.data.result.exitCode, 0);
    assert.match(runRes.data.result.stdout, /SANDBOX_OK/);
    assert.equal(runRes.data.session.status, 'completed');

    // 7. Delete workspace & stop container
    const delRes = await dispatchApp(app, 'DELETE', `/api/workspaces/${wsId}`);
    assert.equal(delRes.status, 200);
    assert.equal(containerManager.getEnvironment(wsId), null);
  } finally {
    await containerManager.cleanupAll();
  }
});
