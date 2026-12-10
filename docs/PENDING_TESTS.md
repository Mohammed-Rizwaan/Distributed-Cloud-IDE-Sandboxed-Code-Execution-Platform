# Pending Tests (Deferred / Not Tested in Node)

## Phase 7 — Offline WebAssembly Fallback (NOT TESTED in a real browser)
Node cannot honestly verify browser `<iframe sandbox="allow-scripts">` CSP enforcement or browser Blob Web Workers (we do **not** fake them with Node shims). Please verify manually in Chrome/Edge:
1. Open `http://localhost:5173` while backend is running (so `esbuild.wasm` preloads once).
2. Stop the backend (`Ctrl+C`).
3. Click **`Run in browser (offline)`** on `/src/index.js` → should print `Hello from Cloud IDE!` (two-file ES import using latest editor contents).
4. Try an infinite loop (`while (true) {}`) → should terminate after ~3s with `TIMED OUT` and remove the hidden iframe/worker.
5. Try blocking network from user code inside the offline runner:
   - `fetch('http://127.0.0.1:4000/api/health')`
   - `new WebSocket('ws://127.0.0.1:4000/ws/yjs')`
   - `import('http://127.0.0.1:4000/api/health')`
   - `self.constructor.constructor('return fetch')()('http://127.0.0.1:4000/api/health')`
   → Confirm browser CSP blocks all of them (network/DevTools console shows CSP violation) because `sandbox="allow-scripts"` has opaque `null` origin and `default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none';` (no `'unsafe-eval'`, so even `constructor('...')` is blocked!).
6. Confirm **no** hidden `<iframe>` remains in `document.querySelectorAll('iframe')` after completion or timeout.
7. Confirm importing an npm package (`import x from 'lodash'`) shows the clear offline unsupported-package error message.

## Phase 6 — Pair Programming (Deferred)
- Two-browser visual remote cursor labels/colors and live LSP updates from a peer's typing.
- Debounced Yjs save failing against a running Docker volume (quota/symlink) surfacing `Save failed` in the UI.
- Full CI run on GitHub Actions.
