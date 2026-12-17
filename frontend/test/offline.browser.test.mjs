import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import * as esbuild from 'esbuild-wasm';
import {
  bundleWorkspaceOffline,
  buildSandboxedIframeSrcdoc,
} from '../src/services/offlineBundler.js';

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const hasChrome = fs.existsSync(CHROME_PATH);

async function runInBrowserPage(page, code, timeoutMs = 2000, maxOutputBytes = 65536) {
  const token = `tok-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const html = buildSandboxedIframeSrcdoc(token);

  return page.evaluate(
    ({ html, token, code, timeoutMs, maxOutputBytes }) =>
      new Promise((resolve) => {
        const iframe = document.createElement('iframe');
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.style.display = 'none';
        iframe.srcdoc = html;

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer = null;

        const cleanup = () => {
          if (timer) clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          try {
            iframe.contentWindow?.postMessage({ type: 'terminate', token }, '*');
          } catch {}
          iframe.remove();
        };

        const finish = (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            ...res,
            stdout,
            stderr,
            remainingIframes: document.querySelectorAll('iframe').length,
          });
        };

        const onMsg = (ev) => {
          if (ev.source !== iframe.contentWindow) return;
          if (!ev.data || ev.data.token !== token) return;
          if (ev.data.type === 'iframe-ready') {
            timer = setTimeout(() => {
              finish({ exitCode: 124, timedOut: true, outputLimitExceeded: false });
            }, timeoutMs);
            iframe.contentWindow.postMessage(
              { type: 'start', token, code, maxOutputBytes },
              '*'
            );
          } else if (ev.data.type === 'stdout') {
            stdout += ev.data.data;
          } else if (ev.data.type === 'stderr') {
            stderr += ev.data.data;
          } else if (ev.data.type === 'done') {
            finish({
              exitCode: ev.data.exitCode ?? 0,
              timedOut: false,
              outputLimitExceeded: Boolean(ev.data.outputLimitExceeded),
            });
          }
        };

        window.addEventListener('message', onMsg);
        document.body.appendChild(iframe);
      }),
    { html, token, code, timeoutMs, maxOutputBytes }
  );
}

test('Real headless Chrome: offline.js (backend up & stopped), CSP attacks, two-file import, infinite loop, syntax error, special chars', { skip: !hasChrome ? 'Chrome not installed' : false }, async () => {
  // Start a dummy "backend" server to prove fetch/dynamic import NEVER reaches it
  let backendHits = 0;
  const dummyBackend = http.createServer((req, res) => {
    backendHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ status: 'ok' }));
  });
  await new Promise((r) => dummyBackend.listen(0, '127.0.0.1', r));
  const backendPort = dummyBackend.address().port;
  const backendUrl = `http://127.0.0.1:${backendPort}/api/health`;

  const hostServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!DOCTYPE html><html><body>offline browser test</body></html>');
  });
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  const hostUrl = `http://127.0.0.1:${hostServer.address().port}/`;

  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });

  try {
    const page = await browser.newPage();
    await page.goto(hostUrl);

    const offlineSrc = `
console.log('HELLO');
fetch('${backendUrl}')
  .then(() => console.log('LEAK'))
  .catch(() => console.log('BLOCKED'));
`;
    const offlineBundle = await bundleWorkspaceOffline(esbuild, {
      entryPath: '/offline.js',
      files: [{ path: '/offline.js', type: 'file', content: offlineSrc }],
    });

    // 1. With backend RUNNING: must print HELLO then BLOCKED and hit backend 0 times
    const rUp = await runInBrowserPage(page, offlineBundle, 3000);
    assert.equal(rUp.exitCode, 0, rUp.stderr);
    assert.equal(rUp.stdout, 'HELLO\nBLOCKED\n');
    assert.equal(backendHits, 0, 'Sandboxed iframe must not reach running backend');
    assert.equal(rUp.remainingIframes, 0);

    // 2. Also prove self.constructor.constructor, dynamic import(), and WebSocket are blocked by CSP
    const cspAttackCode = `
try {
  const fn = self.constructor.constructor('return 1');
  console.log('EVAL_LEAK=' + fn());
} catch (e) {
  console.log('EVAL_BLOCKED');
}
try {
  const ws = new WebSocket('ws://127.0.0.1:${backendPort}/ws/yjs');
  ws.onopen = () => { console.log('WS_LEAK'); ws.close(); };
  ws.onerror = () => console.log('WS_BLOCKED');
} catch (e) {
  console.log('WS_BLOCKED');
}
import('${backendUrl}')
  .then(() => console.log('IMPORT_LEAK'))
  .catch(() => console.log('IMPORT_BLOCKED'));
`;
    const rCsp = await runInBrowserPage(page, cspAttackCode, 3000);
    assert.match(rCsp.stdout, /EVAL_BLOCKED/);
    assert.match(rCsp.stdout, /WS_BLOCKED/);
    assert.match(rCsp.stdout, /IMPORT_BLOCKED/);
    assert.doesNotMatch(rCsp.stdout, /EVAL_LEAK|WS_LEAK|IMPORT_LEAK/);
    assert.equal(backendHits, 0);
    assert.equal(rCsp.remainingIframes, 0);

    // 3. Stop the dummy backend and verify offline.js still prints HELLO then BLOCKED
    await new Promise((r) => dummyBackend.close(r));
    const rDown = await runInBrowserPage(page, offlineBundle, 3000);
    assert.equal(rDown.exitCode, 0, rDown.stderr);
    assert.equal(rDown.stdout, 'HELLO\nBLOCKED\n');
    assert.equal(rDown.remainingIframes, 0);

    // 4. Two-file ES module import
    const twoFileBundle = await bundleWorkspaceOffline(esbuild, {
      entryPath: '/src/index.js',
      files: [
        { path: '/src/utils.js', type: 'file', content: 'export const greet = (x) => "HI_" + x;\n' },
        { path: '/src/index.js', type: 'file', content: "import { greet } from './utils.js';\nconsole.log(greet('BROWSER'));\n" },
      ],
    });
    const rTwo = await runInBrowserPage(page, twoFileBundle, 3000);
    assert.equal(rTwo.exitCode, 0, rTwo.stderr);
    assert.equal(rTwo.stdout, 'HI_BROWSER\n');
    assert.equal(rTwo.remainingIframes, 0);

    // 5. Infinite loop is terminated by timeout and iframe removed
    const rLoop = await runInBrowserPage(page, 'while (true) {}', 800);
    assert.equal(rLoop.timedOut, true);
    assert.equal(rLoop.exitCode, 124);
    assert.equal(rLoop.remainingIframes, 0);

    // 6. Syntax error rejected cleanly by esbuild-wasm
    await assert.rejects(
      () =>
        bundleWorkspaceOffline(esbuild, {
          entryPath: '/bad.js',
          files: [{ path: '/bad.js', type: 'file', content: 'const x = (;' }],
        }),
      /Unexpected|syntax/i
    );

    // 7. Output containing quotes, backslashes, and newlines
    const specialSrc = `console.log("double \\"quote\\", single 'quote', slash \\\\, line1\\nline2");\n`;
    const specialBundle = await bundleWorkspaceOffline(esbuild, {
      entryPath: '/special.js',
      files: [{ path: '/special.js', type: 'file', content: specialSrc }],
    });
    const rSpec = await runInBrowserPage(page, specialBundle, 3000);
    assert.equal(rSpec.exitCode, 0, rSpec.stderr);
    assert.equal(rSpec.stdout, `double "quote", single 'quote', slash \\, line1\nline2\n`);
    assert.equal(rSpec.remainingIframes, 0);

    console.log(
      'BROWSER_REPORT=' +
        JSON.stringify(
          {
            backendRunning: rUp.stdout.trim(),
            backendHits,
            cspAttacks: rCsp.stdout.trim(),
            backendStopped: rDown.stdout.trim(),
            twoFileImport: rTwo.stdout.trim(),
            infiniteLoop: { timedOut: rLoop.timedOut, exitCode: rLoop.exitCode },
            specialChars: rSpec.stdout.trim(),
            remainingIframes: rSpec.remainingIframes,
          },
          null,
          2
        )
    );
  } finally {
    await browser.close();
    hostServer.close();
    dummyBackend.close();
  }
});
