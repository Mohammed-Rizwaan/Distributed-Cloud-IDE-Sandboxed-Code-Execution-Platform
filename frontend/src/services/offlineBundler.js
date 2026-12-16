/**
 * Pure virtual-fs bundler & sandboxed iframe HTML builder for offline execution.
 * Usable directly in both the browser and Node tests (no browser shims).
 */

export const OFFLINE_IFRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none';";

function normalizeVirtualPath(rawPath) {
  const clean = String(rawPath || '').replace(/\\/g, '/').trim();
  const parts = clean.split('/').filter(Boolean);
  const resolved = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return `/${resolved.join('/')}`;
}

function resolveRelativePath(fromPath, specifier) {
  const baseDir = fromPath.slice(0, fromPath.lastIndexOf('/')) || '';
  return normalizeVirtualPath(`${baseDir}/${specifier}`);
}

function findVirtualFile(fileMap, candidate) {
  const exts = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.json'];
  for (const ext of exts) {
    const p = candidate + ext;
    if (fileMap.has(p)) return p;
  }
  for (const idx of ['/index.js', '/index.mjs', '/index.ts']) {
    const p = candidate + idx;
    if (fileMap.has(p)) return p;
  }
  return null;
}

function loaderForPath(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'ts';
  if (lower.endsWith('.json')) return 'json';
  return 'js';
}

/**
 * Bundles JavaScript / TypeScript workspace files into a single IIFE script using `esbuild-wasm`.
 * Bare package imports (npm / Node built-ins) fail with a clear message.
 *
 * @param {object} esbuild - Initialized esbuild-wasm module
 * @param {{ entryPath: string, files: Array<{ path: string, type?: string, content?: string }> }} opts
 * @returns {Promise<string>} Bundled JS code
 */
export async function bundleWorkspaceOffline(esbuild, { entryPath, files }) {
  const normEntry = normalizeVirtualPath(entryPath);
  const lowerEntry = normEntry.toLowerCase();
  if (!/\.(js|mjs|cjs|ts|mts|cts)$/.test(lowerEntry)) {
    throw new Error(
      `Unsupported file type for offline browser run: "${normEntry}". Supported: .js, .mjs, .cjs, .ts.`
    );
  }

  const fileMap = new Map();
  for (const f of files || []) {
    if (f.type && f.type !== 'file') continue;
    fileMap.set(normalizeVirtualPath(f.path), String(f.content ?? ''));
  }

  if (!fileMap.has(normEntry)) {
    throw new Error(`Entry file not found in workspace: "${normEntry}".`);
  }

  const virtualFsPlugin = {
    name: 'cloudide-virtual-fs',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') {
          return { path: normEntry, namespace: 'cloudide-vfs' };
        }
        const spec = args.path;
        if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
          const candidate = spec.startsWith('/')
            ? normalizeVirtualPath(spec)
            : resolveRelativePath(args.importer, spec);
          const found = findVirtualFile(fileMap, candidate);
          if (!found) {
            return {
              errors: [{ text: `Imported workspace file not found: "${spec}" (from ${args.importer})` }],
            };
          }
          return { path: found, namespace: 'cloudide-vfs' };
        }
        // Reject npm packages and Node built-ins clearly
        return {
          errors: [
            {
              text: `Offline mode does not support npm package or Node built-in imports ("${spec}"). Only relative imports between workspace files are supported.`,
            },
          ],
        };
      });

      build.onLoad({ filter: /.*/, namespace: 'cloudide-vfs' }, (args) => {
        return {
          contents: fileMap.get(args.path) ?? '',
          loader: loaderForPath(args.path),
        };
      });
    },
  };

  const result = await esbuild.build({
    entryPoints: [normEntry],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    plugins: [virtualFsPlugin],
  });

  if (result.errors?.length > 0) {
    throw new Error(result.errors.map((e) => e.text).join('\n'));
  }

  return result.outputFiles[0].text;
}

/**
 * Generates the srcdoc HTML for the hidden `<iframe sandbox="allow-scripts">` runner.
 * - Opaque `null` origin (no `allow-same-origin`).
 * - Strict CSP (`default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none';`).
 * - Spawns a Blob Web Worker inside the sandboxed iframe and relays output via `postMessage`.
 */
export function buildSandboxedIframeSrcdoc(runToken) {
  const tokenJson = JSON.stringify(runToken);
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${OFFLINE_IFRAME_CSP}" />
</head>
<body>
<script>
(function () {
  var TOKEN = ${tokenJson};
  var activeWorker = null;
  var activeBlobUrl = null;

  function cleanup() {
    if (activeWorker) {
      try { activeWorker.terminate(); } catch (e) {}
      activeWorker = null;
    }
    if (activeBlobUrl) {
      try { URL.revokeObjectURL(activeBlobUrl); } catch (e) {}
      activeBlobUrl = null;
    }
  }

  function post(msg) {
    msg.token = TOKEN;
    parent.postMessage(msg, '*');
  }

  function createWorkerHarness(maxBytes) {
    var __outBytes = 0;
    var __maxBytes = maxBytes;
    var __syncDone = false;
    var __exitCode = 0;
    var __idleTimer = null;
    var __finished = false;
    var __pendingAsync = 0;

    function __finish(code) {
      if (__finished) return;
      __finished = true;
      if (__idleTimer) clearTimeout(__idleTimer);
      self.postMessage({ type: 'done', exitCode: code });
    }

    function __scheduleSettle(delayMs) {
      if (!__syncDone || __finished) return;
      if (__idleTimer) clearTimeout(__idleTimer);
      if (__pendingAsync > 0) return;
      __idleTimer = setTimeout(function () {
        __finish(__exitCode);
      }, delayMs);
    }

    function __fmt(args) {
      return args.map(function (a) {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch (e) { return String(a); }
      }).join(' ') + String.fromCharCode(10);
    }

    function __emit(stream, text) {
      __outBytes += text.length;
      if (__outBytes > __maxBytes) {
        __finished = true;
        self.postMessage({ type: 'limit' });
        self.close();
        return;
      }
      self.postMessage({ type: stream, data: text });
      __scheduleSettle(150);
    }

    var __realConsole = {
      log: function () { __emit('stdout', __fmt(Array.prototype.slice.call(arguments))); },
      info: function () { __emit('stdout', __fmt(Array.prototype.slice.call(arguments))); },
      warn: function () { __emit('stderr', __fmt(Array.prototype.slice.call(arguments))); },
      error: function () { __emit('stderr', __fmt(Array.prototype.slice.call(arguments))); }
    };
    self.console = __realConsole;

    self.__offlineDone = function (code) {
      __syncDone = true;
      __exitCode = code || 0;
      __scheduleSettle(200);
    };
    self.__offlineEmit = __emit;
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== parent || !ev.data || ev.data.token !== TOKEN) return;
    if (ev.data.type === 'terminate') {
      cleanup();
      return;
    }
    if (ev.data.type !== 'start') return;

    var code = ev.data.code;
    var maxBytes = ev.data.maxOutputBytes || 65536;
    var nl = String.fromCharCode(10);
    var workerSource = [
      '(' + createWorkerHarness.toString() + ')(' + JSON.stringify(maxBytes) + ');',
      'try {',
      code,
      '  self.__offlineDone(0);',
      '} catch (err) {',
      '  self.__offlineEmit("stderr", String((err && err.stack) || err) + String.fromCharCode(10));',
      '  self.__offlineDone(1);',
      '}'
    ].join(nl);

    var blob = new Blob([workerSource], { type: 'text/javascript' });
    activeBlobUrl = URL.createObjectURL(blob);
    activeWorker = new Worker(activeBlobUrl);

    activeWorker.onmessage = function (wEv) {
      var m = wEv.data;
      if (m.type === 'stdout' || m.type === 'stderr') {
        post(m);
      } else if (m.type === 'limit') {
        cleanup();
        post({ type: 'done', exitCode: 137, outputLimitExceeded: true });
      } else if (m.type === 'done') {
        cleanup();
        post({ type: 'done', exitCode: m.exitCode });
      }
    };

    activeWorker.onerror = function (err) {
      cleanup();
      post({ type: 'stderr', data: (err.message || 'Worker runtime error') + nl });
      post({ type: 'done', exitCode: 1 });
    };
  });

  post({ type: 'iframe-ready' });
})();
</script>
</body>
</html>`;
}
