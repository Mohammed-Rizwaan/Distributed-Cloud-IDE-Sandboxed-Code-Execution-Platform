import test from 'node:test';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild-wasm';
import {
  bundleWorkspaceOffline,
  buildSandboxedIframeSrcdoc,
  OFFLINE_IFRAME_CSP,
} from '../src/services/offlineBundler.js';

// Note: Node cannot test real browser <iframe sandbox="allow-scripts"> CSP enforcement
// or browser Blob Web Workers. Those are honestly logged as NOT TESTED in docs/PENDING_TESTS.md.

test('esbuild-wasm bundles a two-file JS/TS workspace using latest contents and relative imports', async () => {
  const bundled = await bundleWorkspaceOffline(esbuild, {
    entryPath: '/src/index.ts',
    files: [
      {
        path: '/src/utils.ts',
        type: 'file',
        content: 'export function greet(name: string): string { return `OFFLINE_HI_${name}`; }\n',
      },
      {
        path: '/src/index.ts',
        type: 'file',
        content: "import { greet } from './utils';\nconsole.log(greet('WASM'));\n",
      },
    ],
  });

  assert.match(bundled, /OFFLINE_HI_/);
  assert.match(bundled, /console\.log/);
});

test('bundleWorkspaceOffline rejects npm package and Node built-in imports with a clear message', async () => {
  await assert.rejects(
    () =>
      bundleWorkspaceOffline(esbuild, {
        entryPath: '/src/index.js',
        files: [
          { path: '/src/index.js', type: 'file', content: "import _ from 'lodash'; console.log(_);\n" },
        ],
      }),
    /does not support npm package or Node built-in imports.*lodash/i
  );

  await assert.rejects(
    () =>
      bundleWorkspaceOffline(esbuild, {
        entryPath: '/src/index.js',
        files: [
          { path: '/src/index.js', type: 'file', content: "import fs from 'node:fs'; console.log(fs);\n" },
        ],
      }),
    /does not support npm package or Node built-in imports.*node:fs/i
  );
});

test('bundleWorkspaceOffline rejects unsupported file types and missing imports clearly', async () => {
  await assert.rejects(
    () =>
      bundleWorkspaceOffline(esbuild, {
        entryPath: '/main.py',
        files: [{ path: '/main.py', type: 'file', content: 'print(1)' }],
      }),
    /Unsupported file type/i
  );

  await assert.rejects(
    () =>
      bundleWorkspaceOffline(esbuild, {
        entryPath: '/src/index.js',
        files: [{ path: '/src/index.js', type: 'file', content: "import { x } from './missing.js';\n" }],
      }),
    /Imported workspace file not found/i
  );
});

test('buildSandboxedIframeSrcdoc enforces strict CSP (connect-src none, no unsafe-eval) and verifies message source + token', () => {
  const html = buildSandboxedIframeSrcdoc('token-123');
  assert.ok(html.includes(OFFLINE_IFRAME_CSP));
  assert.match(OFFLINE_IFRAME_CSP, /default-src 'none'/);
  assert.match(OFFLINE_IFRAME_CSP, /connect-src 'none'/);
  assert.match(OFFLINE_IFRAME_CSP, /worker-src blob:/);
  assert.doesNotMatch(OFFLINE_IFRAME_CSP, /unsafe-eval/);
  assert.match(html, /ev\.source !== parent/);
  assert.match(html, /activeWorker\.terminate\(\)/);
});
