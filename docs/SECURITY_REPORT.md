# Security Report

**Updated:** 2026-12-27 (Phase 8)  
**Scope:** Real hardened Docker containers (`cloudide-sandbox:latest`), internal `runner` service, Docker Compose deployment via Nginx (`127.0.0.1:8080`), and offline WebAssembly browser runner.

## Critical Residual Risk: Docker Socket on `backend`

> **IMPORTANT:** The `backend` container **still mounts `/var/run/docker.sock`** so it can manage per-workspace volumes, interactive terminals (`/ws/pty`), file sync (`docker exec`), and LSP containers. Therefore, **separating script execution into the `runner` service does NOT eliminate the Docker socket compromise risk.** Anyone who gains code execution inside `backend` (or `runner`) has full root-equivalent control over the Docker host daemon.

In a future hardening phase, Docker API calls should be mediated by a restricted socket proxy (e.g., filtering allowed endpoints/parameters) or moved to rootless/VM-isolated execution (e.g., Firecracker, gVisor, Kata Containers).

## Architecture & Isolation Summary

| Service | Network(s) | Published Host Port | Mounts `/var/run/docker.sock`? | Role |
| :--- | :--- | :--- | :---: | :--- |
| `reverse-proxy` (Nginx) | `default`, `control-plane` | **`127.0.0.1:8080:80` only** | No | Reverse proxy, WebSocket upgrade, `ip_hash` sticky routing |
| `frontend` | `default` | None | No | Serves built React/Vite bundle + local `esbuild-wasm` |
| `backend` | `control-plane`, `runner-plane` | None | **Yes (required today)** | REST API, Yjs relay, PTY, LSP, volume sync |
| `runner` | `runner-plane` (internal only) | None | **Yes (required today)** | One-off ephemeral Run containers with strict allowlist + `RUNNER_TOKEN` |
| `mongo` (`mongo:8`) | `control-plane` | None | No | Persistent MongoDB storage |
| User sandbox containers | `NetworkMode: none` | None | **No** | Ephemeral Run, workspace shell, read-only LSP |

## Verified Phase 8 Checks (Real Docker & Real Headless Chrome)

### 1. Container Escape & Lateral Network Isolation (`backend/test/phase8.escape-network.test.js`)
Executed inside a real ephemeral sandbox container (`cloudide-sandbox:latest`):

| Check | Result | Expected |
| :--- | :--- | :--- |
| Effective UID (`process.getuid()`) | `1001` | Non-root (`1001`) |
| `/var/run/docker.sock` present | `false` | `false` |
| Effective Linux capabilities (`CapEff`) | `0000000000000000` | All zero (`CapDrop: ALL`) |
| Write to `/etc/escape_test` | `EROFS` | Read-only rootfs |
| Write to `/escape_root` | `EROFS` | Read-only rootfs |
| TCP to `mongo:27017` | `TIMEOUT` (DNS unreachable) | Blocked |
| TCP to `runner:5000` | `TIMEOUT` (DNS unreachable) | Blocked |
| TCP to `backend:4000` | `TIMEOUT` (DNS unreachable) | Blocked |
| TCP to `127.0.0.1:27017` | `BLOCKED:ECONNREFUSED` | Blocked |
| TCP to `1.1.1.1:80` | `BLOCKED:ENETUNREACH` | Blocked |

### 2. Internal Runner Service (`runner/server.js`)
- `RUNNER_TOKEN` is **required** with no default (`docker compose` fails fast if unset; `runner` exits immediately if empty).
- Requests without or with wrong `X-Runner-Token` return HTTP `401`.
- Strict request allowlist: only `workspaceId`, `filePath`, and clamped `timeoutMs` / `maxOutputBytes` are accepted. Injected `command`, `cmd`, `volumeName`, `resourceLimits`, `hostConfig`, `user`, and `image` fields are ignored (verified live: `ALLOWLIST_TEST_COMMAND=node src/index.js`, `ALLOWLIST_TEST_STDOUT=HELLO_FROM_SAFE_RUNNER`, exit `0`).
- `runner:5000` is unreachable from the host (`127.0.0.1:5000` times out) and unreachable through Nginx (`127.0.0.1:8080/runner/health` returns `404`).

### 3. Browser Offline Runner Isolation (`frontend/test/offline.browser.test.mjs`)
Executed in real headless Chromium (`playwright-core@1.66.1`):
- Runs user code inside a hidden `<iframe sandbox="allow-scripts">` (no `allow-same-origin`) with CSP `default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none';` and an inner Blob Web Worker.
- `fetch('http://127.0.0.1:4000/api/health')` -> `BLOCKED` (`backendHits: 0`, both with backend running and stopped).
- `self.constructor.constructor(...)` -> `EVAL_BLOCKED`.
- `new WebSocket(...)` -> `WS_BLOCKED`.
- Dynamic `import(...)` -> `IMPORT_BLOCKED`.
- Infinite loop terminated cleanly (`timedOut: true`, `exitCode: 124`).
- `remainingIframes: 0` after completion.

### 4. Prior Sandbox Hardening Still Active
All user containers keep `User: 1001:1001`, `CapDrop: ['ALL']`, `SecurityOpt: ['no-new-privileges:true', seccomp=...]`, `ReadonlyRootfs: true`, `NetworkMode: 'none'`, `Init: true` (`docker-init`/`tini`), `Memory: 256 MB` (`512 MB` read-only for LSP containers only), `PidsLimit: 64`, `fsize: 32 MiB`, `/tmp` tmpfs `64 MiB` (`rw,noexec,nosuid`), and `UV_USE_IO_URING=0`.

## Known Limits & Deferred Items

1. **No authentication / authorization yet (Phase 4 skipped):** Anyone who can reach `127.0.0.1:8080` can access all workspaces. Do **not** bind Nginx to `0.0.0.0` or expose it to the internet until login and ownership checks are implemented.
2. **Docker socket still mounted on `backend` and `runner`:** Both run as root inside their containers to access `/var/run/docker.sock`.
3. **No hard per-volume disk quota on Docker Desktop:** Default overlay/volume driver does not enforce `--storage-opt size=...`. Mitigations are `fsize` (`32 MiB` max single file), `64 MiB` `/tmp` tmpfs, and a **soft `100 MB` limit** checked before IDE saves and Runs (not enforced inside an interactive Terminal).
4. **Offline browser runner cannot install npm packages:** Only relative imports between workspace JS/TS files are supported offline.
5. **No network inside containers:** `npm install` and `pip install` inside workspaces do not work by design.
