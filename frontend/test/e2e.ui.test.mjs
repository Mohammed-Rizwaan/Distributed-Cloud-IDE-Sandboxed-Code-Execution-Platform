import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const DIST_DIR = path.resolve(ROOT, 'frontend/dist-test');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const TEST_PORT = 4099;
const UI_PORT = 5179;
const UI_ORIGIN = `http://127.0.0.1:${UI_PORT}`;
const TEST_MONGO = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function startFrontendProxyServer() {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', UI_ORIGIN);
    if (reqUrl.pathname.startsWith('/api')) {
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: TEST_PORT,
          path: reqUrl.pathname + reqUrl.search,
          method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${TEST_PORT}` },
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', (err) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Backend unreachable: ${err.message}` }));
      });
      req.pipe(proxyReq);
      return;
    }

    let filePath = path.join(DIST_DIR, reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST_DIR, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const upstream = net.connect(TEST_PORT, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  return new Promise((resolve) => {
    server.listen(UI_PORT, '127.0.0.1', () => resolve(server));
  });
}

async function waitForHealth(timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${TEST_PORT}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Test backend health check timed out');
}

function startBackendProcess() {
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(ROOT, 'backend'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(TEST_PORT),
      MONGODB_URI: TEST_MONGO,
      CONTAINER_LABEL_SCOPE: 'test',
      CORS_ORIGIN: UI_ORIGIN,
      SESSION_SECRET: 'ui-test-session-secret-at-least-32-chars!!',
      DOCKER_EXEC_TIMEOUT_MS: '10000',
      RUNNER_URL: '',
      RUNNER_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  return { child, getLogs: () => logs };
}

async function stopBackendProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, 5000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

async function cleanupTestScope() {
  // Clean up test DB & test containers/volumes using backend helpers in a short subprocess
  await new Promise((resolve) => {
    const c = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import mongoose from 'mongoose';
        import { connectDatabase, disconnectDatabase } from './src/config/db.js';
        import { containerManager } from './src/services/containerManager.js';
        await connectDatabase();
        await mongoose.connection.db.dropDatabase();
        await containerManager.cleanupOrphans({ includeVolumes: true });
        await disconnectDatabase();
        `,
      ],
      {
        cwd: path.join(ROOT, 'backend'),
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          MONGODB_URI: TEST_MONGO,
          CONTAINER_LABEL_SCOPE: 'test',
          CORS_ORIGIN: UI_ORIGIN,
        },
        stdio: 'inherit',
      }
    );
    c.on('exit', () => resolve());
  });
}

async function setMonacoContent(page, text) {
  await page.waitForSelector('.monaco-editor .view-lines', { timeout: 15000 });
  await page.evaluate((value) => {
    const editor = window.__monacoTestEditor || window.monaco?.editor?.getEditors?.()[0];
    if (editor) {
      editor.setValue(value);
      return true;
    }
    return false;
  }, text);
  // Fallback if monaco isn't exposed on window: select-all and type
  const hasGlobal = await page.evaluate(() => Boolean(window.monaco?.editor?.getEditors?.()[0]));
  if (!hasGlobal) {
    await page.click('.monaco-editor .view-lines');
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText(text);
  }
}

test('Stage B Playwright Real-UI Suite (isolated test DB & scope=test)', { timeout: 240_000 }, async (t) => {
  if (!fs.existsSync(CHROME_PATH)) {
    t.skip('Chrome binary not found');
    return;
  }

  // Build an isolated test bundle with relative /api & same-origin /ws so root .env VITE_* cannot override port 5179
  await new Promise((resolve, reject) => {
    const build = spawn(
      process.platform === 'win32' ? 'cmd.exe' : 'npx',
      process.platform === 'win32'
        ? ['/c', 'npx', 'vite', 'build', '--outDir', 'dist-test', '--emptyOutDir']
        : ['vite', 'build', '--outDir', 'dist-test', '--emptyOutDir'],
      {
        cwd: path.join(ROOT, 'frontend'),
        env: { ...process.env, VITE_API_URL: '/api', VITE_WS_URL: '' },
        stdio: 'inherit',
      }
    );
    build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Test Vite build failed: ${code}`))));
  });

  await cleanupTestScope();
  const proxyServer = await startFrontendProxyServer();
  let backend = startBackendProcess();
  let browser = null;

  try {
    await waitForHealth();
    browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });

    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('[ui-pageerror]', err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[ui-console-error]', msg.text());
    });

    // 1. Register user via UI, verify starter workspace, create file, edit, save, reload & restart backend
    await page.goto(UI_ORIGIN, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button:has-text("Need an account? Register")', { timeout: 15000 });
    await page.click('button:has-text("Need an account? Register")');
    await page.fill('input[placeholder="Full name"]', 'UI Tester');
    await page.fill('input[placeholder="Email address"]', 'uitester@example.com');
    await page.fill('input[placeholder*="Password"]', 'Password123!');
    await page.click('button[type="submit"]');
    await page.waitForSelector('.monaco-editor .view-lines', { timeout: 20000 });

    // Create a new file via Explorer "New File" prompt
    page.once('dialog', (d) => d.accept('/src/persist_check.js'));
    await page.click('button[title="New File"]');
    await page.waitForSelector('.tree-row:has-text("persist_check.js")', { timeout: 10000 });

    await setMonacoContent(page, 'console.log("PERSIST_STAGE_B_OK");\n');
    await page.click('button:has-text("Save")');
    await page.waitForSelector('.badge:has-text("Saved")', { timeout: 10000 });

    // Restart backend and reload page to verify MongoDB + container volume persistence
    await stopBackendProcess(backend.child);
    backend = startBackendProcess();
    await waitForHealth();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tree-row:has-text("persist_check.js")', { timeout: 15000 });
    await page.click('.tree-row:has-text("persist_check.js")');

    // 2. Run JS (persist_check.js), package.json (npm start), and Python (new Python workspace)
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes('PERSIST_STAGE_B_OK') && document.body.innerText.includes('exit=0'),
      { timeout: 25000 }
    );

    // Run package.json (npm start)
    await page.click('.tree-row:has-text("package.json")');
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    try {
      await page.waitForFunction(
        () => document.body.innerText.includes('Hello from Cloud IDE!') && document.body.innerText.includes('exit=0'),
        { timeout: 25000 }
      );
    } catch (err) {
      const outText = await page.evaluate(() => document.querySelector('.output-body')?.innerText || '');
      throw new Error(`npm start wait failed: ${err.message}\nOUTPUT_BODY:\n${outText}\nBACKEND_LOGS:\n${backend.getLogs().slice(-1000)}`);
    }

    // Create Python workspace & Run main.py
    await page.click('button:has-text("New")');
    await page.fill('input[placeholder*="Workspace name"]', 'stageb-python');
    await page.selectOption('.modal-card select', 'python-312');
    await page.click('.modal-card button:has-text("Create")');
    await page.waitForSelector('.tree-row:has-text("main.py")', { timeout: 15000 });
    await page.click('.tree-row:has-text("main.py")');
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes('Fibonacci(8):') && document.body.innerText.includes('exit=0'),
      { timeout: 25000 }
    );

    // 3. Multi-Terminal (xterm.js) -> open Terminal 1 and Terminal 2, run independent commands, close Terminal 2
    await page.click('button:has-text("Terminal (xterm.js)")');
    await page.waitForFunction(
      () => document.body.innerText.includes('PTY (/bin/bash): connected'),
      { timeout: 20000 }
    );
    await page.click('.xterm');
    await page.keyboard.type('whoami && echo TERM1_OK\r');
    await page.waitForFunction(
      () => document.body.innerText.includes('sandbox') && document.body.innerText.includes('TERM1_OK'),
      { timeout: 15000 }
    );

    await page.click('button[title="New Terminal"]');
    await page.waitForSelector('span:has-text("Terminal 2")', { timeout: 10000 });
    await page.waitForFunction(
      () => document.body.innerText.includes('PTY (/bin/bash): connected'),
      { timeout: 20000 }
    );
    await page.click('.xterm >> nth=1');
    await page.keyboard.type('echo TERM2_OK\r');
    await page.waitForFunction(
      () => document.body.innerText.includes('TERM2_OK'),
      { timeout: 15000 }
    );
    await page.click('button[title="Close Terminal 2"]');

    // 4. Infinite loop -> timeout -> next Run still works
    await page.click('select[title="Active workspace"]');
    const nodeWsValue = await page.evaluate(() => {
      const opts = Array.from(document.querySelectorAll('select[title="Active workspace"] option'));
      const found = opts.find((o) => o.textContent.includes('node-22'));
      return found?.value || '';
    });
    assert.ok(nodeWsValue, 'Node starter workspace must exist');
    await page.selectOption('select[title="Active workspace"]', nodeWsValue);
    await page.waitForSelector('.tree-row:has-text("index.js")', { timeout: 10000 });

    page.once('dialog', (d) => d.accept('/src/loop.js'));
    await page.click('button[title="New File"]');
    await page.waitForSelector('.tree-row:has-text("loop.js")', { timeout: 10000 });
    await setMonacoContent(page, 'while (true) {}\n');
    await page.click('button:has-text("Save")');
    await page.waitForSelector('.badge:has-text("Saved")', { timeout: 10000 });

    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes('TIMED OUT') || document.body.innerText.includes('exit=124'),
      { timeout: 15000 }
    );

    // Verify next Run works
    await page.click('.tree-row:has-text("index.js")');
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes('Hello from Cloud IDE!') && document.body.innerText.includes('exit=0'),
      { timeout: 25000 }
    );

    // 5. Real LSP autocomplete & Problems tab errors appearing and clearing
    await page.waitForFunction(
      () => document.body.innerText.includes('LSP: connected'),
      { timeout: 25000 }
    );
    await setMonacoContent(page, 'const broken = (;\n');
    await page.click('button:has-text("Problems (")');
    await page.waitForFunction(
      () => !document.body.innerText.includes('Problems (0)'),
      { timeout: 15000 }
    );
    // Fix error & verify Problems clears to 0
    await setMonacoContent(page, "import {  } from './utils.js';\n");
    await page.waitForFunction(
      () => document.body.innerText.includes('Problems (0)'),
      { timeout: 15000 }
    );
    // Trigger autocomplete inside `import {  } from './utils.js';`
    await page.click('.monaco-editor .view-lines');
    await page.keyboard.press('Control+Home');
    for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Control+Space');
    await page.waitForSelector('.monaco-list-row:has-text("greet")', { timeout: 15000 });

    // 6. Two-browser Yjs collaboration with simultaneous edits + offline reconnect merge
    const context2 = await browser.newContext();
    const page2 = await context2.newPage();
    await page2.goto(UI_ORIGIN, { waitUntil: 'domcontentloaded' });
    await page2.waitForSelector('input[placeholder="Email address"]', { timeout: 15000 });
    await page2.fill('input[placeholder="Email address"]', 'uitester@example.com');
    await page2.fill('input[placeholder*="Password"]', 'Password123!');
    await page2.click('button[type="submit"]');
    await page2.waitForSelector('.monaco-editor .view-lines', { timeout: 20000 });
    await page2.selectOption('select[title="Active workspace"]', nodeWsValue);
    await page2.waitForSelector('.tree-row:has-text("utils.js")', { timeout: 10000 });
    await page2.click('.tree-row:has-text("utils.js")');

    await page.click('.tree-row:has-text("utils.js")');
    await page.click('button:has-text("Pair")');
    await page2.click('button:has-text("Pair")');
    await page.waitForFunction(() => document.body.innerText.includes('CRDT: connected'), { timeout: 15000 });
    await page2.waitForFunction(() => document.body.innerText.includes('CRDT: connected'), { timeout: 15000 });

    // Simultaneous edit from page1
    await page.click('.monaco-editor .view-lines');
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\n// COLLAB_P1');
    await page2.waitForFunction(
      () => document.body.innerText.includes('COLLAB_P1'),
      { timeout: 15000 }
    );

    // Offline reconnect merge: go offline on context2, edit both, reconnect
    await context2.setOffline(true);
    await page2.click('.monaco-editor .view-lines');
    await page2.keyboard.press('Control+End');
    await page2.keyboard.type('\n// OFFLINE_P2');
    await context2.setOffline(false);

    await page.waitForFunction(
      () => document.body.innerText.includes('OFFLINE_P2'),
      { timeout: 15000 }
    );
    await context2.close();

    // 7. Offline Run with backend stopped after page load
    await page.click('.tree-row:has-text("index.js")');
    await stopBackendProcess(backend.child);
    await page.click('button:has-text("Run in browser (offline)")');
    await page.waitForFunction(
      () =>
        document.body.innerText.includes('Hello from Cloud IDE!') &&
        document.body.innerText.includes('offline (sandboxed iframe)'),
      { timeout: 15000 }
    );
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopBackendProcess(backend?.child).catch(() => {});
    proxyServer.close();
    fs.rmSync(DIST_DIR, { recursive: true, force: true });
    await cleanupTestScope();
  }
});
