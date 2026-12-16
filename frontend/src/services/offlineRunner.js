import * as esbuild from 'esbuild-wasm';
import wasmUrl from 'esbuild-wasm/esbuild.wasm?url';
import {
  buildSandboxedIframeSrcdoc,
  bundleWorkspaceOffline,
} from './offlineBundler.js';

let initPromise = null;

/**
 * Loads and initializes `esbuild-wasm` once when the page opens so offline
 * execution continues to work if the backend stops later.
 * Served locally from our Vite bundle (no CDN).
 */
export function preloadOfflineRunner() {
  if (!initPromise) {
    initPromise = esbuild
      .initialize({
        wasmURL: wasmUrl,
        worker: true,
      })
      .catch((err) => {
        initPromise = null;
        throw err;
      });
  }
  return initPromise;
}

/**
 * Bundles the workspace's JavaScript/TypeScript files (using latest editor contents)
 * and runs them inside a hidden `<iframe sandbox="allow-scripts">` (no `allow-same-origin`)
 * with strict CSP (`connect-src 'none'`) and an inner Blob Web Worker.
 *
 * Always terminates the worker and removes the iframe after every run.
 * Never switches to this automatically — only invoked by the "Run in browser (offline)" button.
 */
export async function runOfflineInBrowser({
  entryPath,
  files,
  timeoutMs = 3000,
  maxOutputBytes = 64 * 1024,
  onStdout,
  onStderr,
}) {
  const started = performance.now();
  await preloadOfflineRunner();
  const bundledCode = await bundleWorkspaceOffline(esbuild, { entryPath, files });

  const runToken =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;

  return new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.style.display = 'none';
    iframe.srcdoc = buildSandboxedIframeSrcdoc(runToken);

    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      window.removeEventListener('message', onMessage);
      try {
        iframe.contentWindow?.postMessage({ type: 'terminate', token: runToken }, '*');
      } catch {
        // Ignore cross-origin teardown race
      }
      iframe.remove();
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ...result,
        durationMs: Number((performance.now() - started).toFixed(1)),
      });
    };

    const onMessage = (event) => {
      // Strictly verify both message source and per-run token
      if (event.source !== iframe.contentWindow) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.token !== runToken) return;

      if (msg.type === 'iframe-ready') {
        timer = setTimeout(() => {
          onStderr?.(`Execution timed out after ${timeoutMs}ms (worker terminated).\n`);
          finish({ exitCode: 124, timedOut: true, outputLimitExceeded: false });
        }, timeoutMs);
        iframe.contentWindow.postMessage(
          { type: 'start', token: runToken, code: bundledCode, maxOutputBytes },
          '*'
        );
      } else if (msg.type === 'stdout') {
        onStdout?.(msg.data);
      } else if (msg.type === 'stderr') {
        onStderr?.(msg.data);
      } else if (msg.type === 'done') {
        finish({
          exitCode: msg.exitCode ?? 0,
          timedOut: false,
          outputLimitExceeded: Boolean(msg.outputLimitExceeded),
        });
      }
    };

    window.addEventListener('message', onMessage);
    document.body.appendChild(iframe);
  });
}
