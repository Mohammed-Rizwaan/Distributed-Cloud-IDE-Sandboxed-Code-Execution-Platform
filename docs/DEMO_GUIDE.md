# NimbusIDE — Submission & Live Demo Guide

> **Note for Reviewers & Beginners:** Every command, file path, and test result in this guide comes directly from this repository. Nothing is mocked or guessed. Because authentication (Phase 4) is not built yet, the app stays bound to `127.0.0.1` only.

---

## 1. One-Minute Introduction

1. **The problem:** Running untrusted user code on the same server as your backend is dangerous. A single bad script can read your database password, fill your disk, or crash the server.
2. **What I built:** **NimbusIDE**, a browser-based Cloud IDE built with React, Monaco Editor, xterm.js, Node.js/Express, MongoDB, Yjs, WebAssembly (`esbuild-wasm`), and Docker.
3. **Why it matters:** Every user workspace runs inside a locked-down Docker container (non-root user, no internet, read-only root filesystem, memory and CPU limits). Even if user code tries to loop forever, eat all RAM, or touch host files, the container stops it while the IDE stays up. If the backend goes offline, JavaScript and TypeScript can still run in a sandboxed browser iframe.

---

## 2. Before the Demo: Windows Checklist

Run through these 4 checks in PowerShell before you present:

1. **Docker Desktop (WSL2) is running:**
   ```powershell
   & "C:\Users\rizwa\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe" info --format "{{.ServerVersion}}"
   ```
   You should see a version number (for example `29.10.2`). If it errors, open Docker Desktop and wait until the whale icon stops animating.

2. **MongoDB (`ide-mongo`) is running on `127.0.0.1:27017`:**
   ```powershell
   & "C:\Users\rizwa\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe" ps --filter "name=ide-mongo"
   ```
   If `ide-mongo` is stopped, start it:
   ```powershell
   & "C:\Users\rizwa\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe" start ide-mongo
   ```

3. **Required ports are free:**
   - Local mode uses `127.0.0.1:4000` (backend) and `127.0.0.1:5173` (frontend).
   - Docker Compose mode uses `127.0.0.1:8080` (Nginx).
   Check in PowerShell:
   ```powershell
   Get-NetTCPConnection -LocalPort 4000,5173,8080 -ErrorAction SilentlyContinue
   ```
   No output means all three ports are free.

4. **`.env` file exists at the repository root:**
   - Check with `Test-Path .env` (should print `True`).
   - If missing, copy `.env.example` to `.env` (`Copy-Item .env.example .env`).
   - On Windows, if `docker` is not on your `PATH`, set `DOCKER_BIN=C:\Users\rizwa\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe` in `.env` so `node-pty` can launch terminals.
   - Never share or commit `.env`, and never print `RUNNER_TOKEN`.

---

## 3. How to Start and Stop

Run all commands from the repository root:
`c:\Placement Prep Stuff\Intern Projects\Cloud IDE Platform`

### Option A: Local Development Mode (`http://localhost:5173`)

1. **Start backend + frontend together:**
   ```powershell
   npm run dev:full
   ```
   - **What it does:** Runs [scripts/dev-full.mjs](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/scripts/dev-full.mjs), starting Express on `http://127.0.0.1:4000` and Vite on `http://localhost:5173`.
   - **What you should see:**
     - `[backend] [cloud-ide-backend] Listening on http://127.0.0.1:4000 | DB: cloud-ide-platform | Sandbox: docker (cloudide-sandbox:latest, scope=dev, ...)`
     - `[frontend] VITE v6.4.6 ready` and `Local: http://localhost:5173/`
2. **Open in browser:** Go to `http://localhost:5173`.
3. **Stop cleanly:** Press `Ctrl+C` in the PowerShell window. This stops both the backend and Vite processes.


## 4. Screen Tour (Every Button & Panel)

| UI Element | What It Does | One Sentence to Say |
| :--- | :--- | :--- |
| **NimbusIDE** + status badges | Shows container status (`running (docker)`) and `LSP: connected` / `disconnected` / `unsupported`. | "These badges show our real Docker sandbox and language server status." |
| **Workspace selector** (`select`) | Switches between MongoDB workspaces and starts that workspace's container. | "Switching workspaces loads files from MongoDB and boots its isolated container." |
| **New** button | Opens a modal to create a Node.js 22, Python 3.12, or C++17 workspace. | "New creates a workspace in MongoDB and seeds starter files into a Docker volume." |
| **Pair** / **Live (N)** button | Connects/disconnects Yjs CRDT pair programming (`CRDT: connected`) with peer color dots. | "Pair turns on real-time CRDT editing so two browsers merge edits without conflicts." |
| **Save** button + status badge | Saves the active file to MongoDB and syncs it into the Docker volume (`Saved` or `Save failed`). | "Save writes to MongoDB first and copies the file safely into the container volume." |
| **Run** button | Runs the active file inside a fresh, one-off hardened Docker container and streams logs. | "Run spins up a brand-new locked-down container for this run and destroys it right after." |
| **Run in browser (offline)** button | Bundles JS/TS with `esbuild-wasm` and runs it in a `sandbox="allow-scripts"` iframe (`connect-src 'none'`). | "This runs JS or TS completely offline inside a restricted browser iframe with no backend." |
| **Stop** button | Stops the workspace's running Docker container. | "Stop shuts down the workspace container while keeping all saved files in the volume." |
| **Explorer** (`New File`, `New Folder`, trash icon) | Virtualized file tree showing files/folders and allowing create/delete. | "The file tree is virtualized so large folders only render rows visible on screen." |
| **Editor Tabs** + **Monaco Editor** | Multi-file tab bar and Monaco code editor (built-in JS/TS diagnostics disabled so LSP owns intelligence). | "Monaco handles editing, while completions and errors come from our containerized LSP." |
| **Output** tab | Streams `stdout`, `stderr`, exit code, and run duration; reminds that network is disabled. | "Output separates stdout and stderr and reports the exact container exit code." |
| **Terminal (xterm.js)** tab | Multi-terminal panel (`+ New Terminal`, close `×`, Clear, Reconnect) running `/bin/bash` in the container. | "Each terminal tab opens a real bash shell inside the container over a WebSocket PTY." |
| **Problems (N)** tab | Lists real LSP errors/warnings with line and column numbers. | "Problems shows live compiler diagnostics coming from TypeScript or Pyright in a container." |

---

## 5. 7-Minute Demo Script

| Time | Step | What I Click | What I Type | Expected Output | What I Say |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **0:00–1:00** | **Intro & Health** | Open `http://localhost:5173` (or `http://127.0.0.1:8080` in Compose). | *(Nothing)* | Editor loads `/package.json`, topbar shows `running (docker)`. | "This is NimbusIDE. Every workspace has its own Docker volume and non-root container." |
| **1:00–2:00** | **Files & Run (JS + Python)** | Click `/src/index.js` in Explorer -> click **Run**. Then click **New**, create a Python workspace, click `/main.py`, click **Run**. | *(Nothing)* | Output prints `Hello from Cloud IDE!` (`exit=0`), then `Fibonacci(8): [0, 1, 1, 2, 3, 5, 8, 13]` (`exit=0`). | "Both JavaScript and Python run inside fresh ephemeral Docker containers with zero host execution." |
| **2:00–3:00** | **Multi-Terminal** | Switch back to Node workspace -> click **Terminal (xterm.js)** -> click inside terminal -> click **New Terminal**. | `whoami && hostname` (in Terminal 1), `echo second` (in Terminal 2) | Terminal 1 prints `sandbox` and the container ID; Terminal 2 opens an independent bash session. | "Notice `whoami` is `sandbox`, not root, and we can open multiple terminal tabs at once." |
| **3:00–4:00** | **Stop Infinite Loop** | Click **New File** -> type `/src/loop.js` -> edit -> click **Save** -> click **Run**. | `while (true) {}` | After timeout, Output shows `TIMED OUT` (`exit=124`). Next click `/src/index.js` -> **Run** works (`exit=0`). | "Infinite loops are killed inside the container by timeout, and the next Run starts clean." |
| **4:00–5:00** | **Real LSP Autocomplete & Errors** | Click `/src/index.js` -> type broken syntax -> open **Problems**. Fix syntax and type `import {  } from './utils.js';` -> press `Ctrl+Space` inside `{  }`. | `const x = (;` then `import {  } from './utils.js';` | **Problems** shows 1 error, then clears to `Problems (0)`. Autocomplete suggests `greet`. | "Monaco's built-in JS/TS intelligence is turned off; completions and errors come from `typescript-language-server` in a read-only container." |
| **5:00–6:00** | **Pair Programming (Yjs)** | Open a second browser tab to the same URL -> select `/src/utils.js` in both -> click **Pair** in both -> type in Tab 1. | `// hello from tab 1` | Both tabs show `CRDT: connected` and colored peer dots; Tab 2 updates live without replacing text. | "Yjs merges concurrent edits using CRDTs and saves debounced changes to MongoDB." |
| **6:00–7:00** | **Offline WASM Run** | Stop the backend (`Ctrl+C` in local mode, or click **Run in browser (offline)** on `/src/index.js`). | *(Nothing)* | Output prints `Hello from Cloud IDE!` with badge `offline (sandboxed iframe)` (`exit=0`). | "Even with the backend completely stopped, `esbuild-wasm` bundles and runs JS/TS inside a CSP-locked iframe." |

---

## 6. Each Feature Explained

### 6.1 Virtualized File Tree & Persistence
- **What it is:** A scrollable file explorer backed by MongoDB and synced to a per-workspace Docker named volume.
- **Analogy:** Like an index card drawer where you only pull out the 15 cards currently in front of you, while the master binder stays in a locked vault.
- **Request flow:** Click **Save** → `PUT /api/workspaces/:id/files` → Express checks workspace size (`100 MB` soft limit) → `containerManager.writeNodeToContainer()` runs `docker exec` as `1001:1001` with `lstatSync` symlink check → `FileNode` saved in MongoDB.
- **Main files:** [VirtualizedFileTree.jsx](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/frontend/src/components/VirtualizedFileTree.jsx), [workspaces.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/backend/src/routes/workspaces.js), [containerManager.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/backend/src/services/containerManager.js).
- **Why this design:** Using Docker volumes instead of host bind mounts stops user code from ever writing to the host filesystem, and checking `lstatSync` prevents symlink escape attacks.

### 6.2 Ephemeral Container Run & Internal Runner Service
- **What it is:** Runs `.js`, `.mjs`, `.cjs`, `.ts`, `.py`, `.cpp`, and `package.json` (`npm start`) inside a brand-new one-off container per Run.
- **Analogy:** Like giving a guest a brand-new disposable notepad in a locked room, reading their answer through a glass window, and shredding the room afterward.
- **Request flow:** Click **Run** → `POST /api/workspaces/:id/run` → backend builds safe command array (or forwards `{ workspaceId, filePath }` with `X-Runner-Token` to `runner:5000` in Compose) → Docker creates ephemeral container (`cloudide.role=run`, `NetworkMode: none`, `CapDrop: ALL`, `ReadonlyRootfs: true`, `Init: true`, `256 MB` RAM) → streams NDJSON `stdout`/`stderr` → destroys container in `finally`.
- **Main files:** [workspaces.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/backend/src/routes/workspaces.js), [runner/server.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/runner/server.js), [sandboxPolicy.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/backend/src/services/sandboxPolicy.js).
- **Why this design:** A fresh container per Run guarantees even a detached background child process cannot survive past the container's removal.

### 6.3 Multi-Terminal PTY (`xterm.js` + `node-pty`)
- **What it is:** Up to 3–4 concurrent interactive `/bin/bash` terminals per workspace inside the workspace container.
- **Analogy:** Like opening multiple walkie-talkie channels into the same locked workshop.
- **Request flow:** Open **Terminal** tab → WebSocket to `/ws/pty?workspaceId=...` (strict `Origin` check) → `ptyManager.js` spawns `node-pty` running `docker exec -it <container> /bin/bash` (with `useConptyDll: true` on Windows) → `stdin`/`stdout`/resize frames flow over WebSocket → closing tab or disconnecting kills the shell and child processes inside the container.
- **Main files:** [TerminalPane.jsx](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/frontend/src/components/TerminalPane.jsx), [ptyManager.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/backend/src/services/ptyManager.js), [wsRouter.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/backend/src/ws/wsRouter.js).
- **Why this design:** Spawning `docker exec -it` directly with an argument array never opens a host shell, and tracking the PTY session lets us clean up orphaned `sleep` or background processes on disconnect.

### 6.4 Real Containerized LSP (Autocomplete & Diagnostics)
- **What it is:** Real `typescript-language-server` (TypeScript 6.0.3) and `pyright` running inside dedicated read-only containers.
- **Analogy:** Like having an assistant read your code through a one-way glass window and pass you spell-check notes without being able to change any files.
- **Request flow:** Open `.js`/`.ts`/`.py` file → `LspClient` opens `/ws/lsp` → `lspProxy.js` acquires a read-only LSP container (`cloudide.role=lsp`, `512 MB` RAM) → proxies JSON-RPC 2.0 `Content-Length` frames over stdio → returns completions, hover, and diagnostics to Monaco.
- **Main files:** [lspClient.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/frontend/src/services/lspClient.js), [lspProxy.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/backend/src/services/lspProxy.js).
- **Why this design:** Mounting `/workspace` read-only in LSP containers keeps language intelligence isolated from user writes, and buffering early WS messages avoids dropping `initialize`.

### 6.5 Real-Time Pair Programming (Yjs CRDT)
- **What it is:** Conflict-free collaborative editing with remote cursors and debounced MongoDB + volume saves.
- **Analogy:** Like two people writing on the same Google Doc where every keystroke has a unique timestamp ID so nothing overwrites anyone else, even if Wi-Fi drops briefly.
- **Request flow:** Click **Pair** → `y-monaco` binds `Y.Text` to Monaco's model → `/ws/yjs` loads the document once from MongoDB → syncs binary Yjs updates + awareness cursors → `yjsRelay.js` debounces saves (`500 ms`) to MongoDB and the container volume.
- **Main files:** [yjsClient.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/frontend/src/services/yjsClient.js), [yjsRelay.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/backend/src/ws/yjsRelay.js).
- **Why this design:** Storing `yjsState` alongside `content` in `FileNode` and enforcing LF line endings keeps REST saves and CRDT edits consistent without text duplication.

### 6.6 Offline WebAssembly Fallback (`esbuild-wasm`)
- **What it is:** Client-side JS/TS bundler + isolated iframe runner that works even when the backend is stopped.
- **Analogy:** Like a battery-powered calculator inside a sealed plastic box: it still works if the power goes out, and it cannot phone anyone.
- **Request flow:** Click **Run in browser (offline)** → `offlineBundler.js` bundles open editor files using locally hosted `esbuild-wasm` → `offlineRunner.js` creates `<iframe sandbox="allow-scripts">` with CSP `connect-src 'none'` → inner Blob Web Worker executes the bundle → `postMessage` streams `stdout`/`stderr` → worker and iframe are destroyed on finish or timeout.
- **Main files:** [offlineBundler.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/frontend/src/services/offlineBundler.js), [offlineRunner.js](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/frontend/src/services/offlineRunner.js).
- **Why this design:** A `sandbox="allow-scripts"` iframe without `allow-same-origin` plus CSP `connect-src 'none'` blocks `fetch`, `WebSocket`, dynamic `import()`, and `self.constructor.constructor` escapes.

---

## 7. Architecture Diagram

```mermaid
flowchart LR
  Browser["Browser (React, Monaco, xterm.js, Yjs, esbuild-wasm)"]
  Nginx["Nginx Reverse Proxy (127.0.0.1:8080, ip_hash WS)"]
  Frontend["Frontend Container (Static Vite Build)"]
  Backend["Backend Container (Express + WS + node-pty)"]
  Mongo["MongoDB 8 (Workspaces, FileNodes, Templates)"]
  Runner["Internal Runner Service (Port 5000, X-Runner-Token)"]
  Sandbox["Hardened Docker Containers (UID 1001, CapDrop ALL, Network none)"]
  Vol["Per-Workspace Docker Volume (/workspace)"]

  Browser -->|"HTTP + WS"| Nginx
  Nginx -->|"/"| Frontend
  Nginx -->|"/api, /ws/pty, /ws/lsp, /ws/yjs"| Backend
  Backend --> Mongo
  Backend -->|"POST /run"| Runner
  Backend -->|"pty, lsp, file sync"| Sandbox
  Runner -->|"ephemeral run"| Sandbox
  Sandbox --> Vol
```

---

## 8. Glossary

1. **Docker Container:** A lightweight, isolated Linux environment used to run user code and language servers (`containerManager.js`).
2. **Docker Volume:** A managed storage folder (`cloudide-ws-<scope>-<id>`) mounted at `/workspace` so user files never live on the host (`containerManager.js`).
3. **Seccomp Profile:** A Linux syscall filter ([seccomp-profile.json](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/sandbox/seccomp-profile.json)) that blocks dangerous kernel calls inside containers (`sandboxPolicy.js`).
4. **Cgroups (Memory / CPU / PIDs limits):** Kernel limits that stop memory bombs and fork bombs (`sandboxPolicy.js`).
5. **Ephemeral Container:** A one-off container (`cloudide.role=run`) created for a single **Run** and deleted immediately after (`containerManager.js`, `runner/server.js`).
6. **`node-pty`:** A Node library that creates a pseudo-terminal (`PTY`) so `xterm.js` can talk to `/bin/bash` inside Docker (`ptyManager.js`).
7. **LSP (Language Server Protocol):** The JSON-RPC protocol Monaco uses to get real completions and errors from TypeScript and Pyright (`lspProxy.js`, `lspClient.js`).
8. **CRDT (Yjs):** A conflict-free replicated data type that merges simultaneous edits from multiple browsers (`yjsRelay.js`, `yjsClient.js`).
9. **`esbuild-wasm`:** A WebAssembly JavaScript/TypeScript bundler bundled locally in `frontend/dist` for offline execution (`offlineBundler.js`).
10. **CSP (`connect-src 'none'`):** A Content Security Policy inside the offline iframe that blocks network requests and `eval` (`offlineBundler.js`).
11. **Nginx `ip_hash`:** A reverse proxy rule that keeps WebSocket connections sticky to the same backend (`nginx.conf`).
12. **NDJSON:** Newline-delimited JSON used to stream `stdout` and `stderr` chunks incrementally during a Run (`workspaces.js`, `runner/server.js`).

---

## 9. 25 Likely Reviewer Questions & Honest Answers

1. **Does user code ever run on your Windows host or inside the Express backend?**
   No. Server-side code runs only inside Docker containers (`User 1001:1001`), and offline code runs inside a sandboxed browser iframe.
2. **Why did you remove `node:vm` and `local-sandbox`?**
   `node:vm` is not a security boundary and shares the backend process. Removing them eliminated host execution.
3. **What happens if Docker Desktop is stopped?**
   The backend fails fast on startup (or `/api/health` returns `503`) and never falls back to running code on the host.
4. **How do you prevent path traversal and symlink escapes when saving files?**
   `normalizeWorkspacePath` rejects `..`, and `writeNodeToContainer` checks `fs.lstatSync` inside the container as UID `1001` before writing.
5. **Why use Docker named volumes instead of host bind mounts?**
   Named volumes keep user files off the Windows host filesystem so the backend never reads or writes user workspace paths on the host.
6. **How do you stop a Run that spawns a detached background process and loops?**
   Each Run uses a dedicated one-off ephemeral container with `Init: true` (`docker-init`), which is stopped and removed on timeout so nothing survives.
7. **Can user code access the internet or call MongoDB from inside a container?**
   No. Every user container runs with `NetworkMode: 'none'`. Verified in `phase8.escape-network.test.js` (`ENETUNREACH` / `ECONNREFUSED` / `TIMEOUT`).
8. **What happens if someone runs a memory bomb or fork bomb?**
   Cgroups kill memory bombs at `256 MB` (`OOMKilled: true`, exit `137`) and block fork bombs at `PidsLimit: 64`. Verified in `phase3.sandbox-proof.test.js`.
9. **Can user code fill up your laptop's hard drive?**
   `/tmp` is a `64 MiB` tmpfs, single files are capped at `32 MiB` (`fsize`), and IDE saves/runs check a `100 MB` soft limit. However, Docker Desktop's default volume driver does not enforce hard per-volume quotas, so Terminal writes are not hard-capped.
10. **Why is `npm install` or `pip install` disabled in the Terminal?**
    Because container networking is disabled (`NetworkMode: 'none'`) to prevent outbound attacks and lateral network movement.
11. **Are files created in the Terminal saved to MongoDB?**
    No. Terminal changes live in the container's `/workspace` volume; the UI displays a clear notice about this.
12. **How do you prove Monaco autocomplete is real and not hardcoded?**
    Monaco's built-in JS/TS diagnostics and suggestions are disabled in `App.jsx`, and `phase5.lsp.test.js` + `e2e.ui.test.mjs` verify real `typescript-language-server` and `pyright` responses from read-only containers.
13. **What happens if the language server container crashes?**
    `lspProxy.js` restarts it (up to 3 times) and replays `initialize`, `initialized`, and `didOpen` for all open documents.
14. **How do you prevent Yjs from duplicating file text on reconnect or restart?**
    `yjsRelay.js` loads the document from MongoDB once per room and normalizes line endings to LF (`\n`).
15. **How does the offline runner block `fetch` or `WebSocket` without shadowing globals?**
    It runs a Blob Web Worker inside a `<iframe sandbox="allow-scripts">` (no `allow-same-origin`) with CSP `connect-src 'none'`. Verified in headless Chrome (`backendHits: 0`).
16. **What are the limits of the offline runner?**
    It only supports JS/TS with relative imports between workspace files; npm packages and Node built-ins are rejected with a clear message.
17. **Why does the `runner` service require `RUNNER_TOKEN` with no default?**
    To ensure only the backend can call `runner:5000/run`, and to prevent an insecure default secret from ever shipping.
18. **What if a caller sends `command: "id"` or `Privileged: true` to `runner`?**
    `runner/server.js` ignores all extra fields and only accepts `workspaceId`, `filePath`, and clamped `timeoutMs`/`maxOutputBytes`.
19. **Does moving Run to `runner` remove the Docker socket risk?**
    No. As documented in [SECURITY_REPORT.md](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/docs/SECURITY_REPORT.md), `backend` still mounts `/var/run/docker.sock` for terminals, LSP, and file sync.
20. **Why is Nginx published on `127.0.0.1:8080` only?**
    Because authentication/login (Phase 4) is not implemented yet, so the platform must never be exposed to `0.0.0.0` or the public internet.
21. **Is the Run endpoint sub-second right now?**
    Not yet: end-to-end Run through Nginx measured `1900.5 ms` warm p50 and `2248.5 ms` cold in [BENCHMARKS.md](file:///c:/Placement%20Prep%20Stuff/Intern%20Projects/Cloud%20IDE%20Platform/docs/BENCHMARKS.md) because each Run creates and destroys a fresh container.
22. **Is the codebase migrated to TypeScript yet?**
    Not yet (`0` `.ts`/`.tsx` files in `backend/`, `runner/`, or `frontend/`). Server-side `.ts` user code execution IS supported via Node 22.
23. **Are GitHub Actions CI workflows present?**
    Not currently — `.github/workflows/ci.yml` was deleted (`git status`: `D .github/workflows/ci.yml`).
24. **What tests are NOT automated yet?**
    `npm run test:demo`, `npm run test:ui`, and `npm run test:compose` all pass; `npm run test:all` was started and interrupted before completion (`NOT VERIFIED` as a single combined run since the Stage C edits).
25. **How were AI tools used in this project?**
    Used as a coding assistant to plan, implement, and debug phase by phase, while every container rule, security claim, and UI flow was verified directly with real MongoDB, real Docker, and real headless Chromium tests.

---

## 10. Troubleshooting During the Demo

| Problem | Exact Fix | What to Say Meanwhile |
| :--- | :--- | :--- |
| **`Error: Failed to connect to MongoDB: connect ECONNREFUSED 127.0.0.1:27017`** | Run `& "C:\Users\rizwa\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe" start ide-mongo` and restart `npm run dev:full`. | "We fail fast when MongoDB is down instead of using an in-memory fallback. Let me start the MongoDB container." |
| **`Docker daemon is unavailable`** | Start Docker Desktop, wait ~15s until `docker info` succeeds, then refresh. | "The backend refuses to run user code on the host when Docker is stopped — that is a core safety rule." |
| **Terminal shows `error` or fails to spawn** | Check `.env` has `DOCKER_BIN=C:\Users\rizwa\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe` and restart `dev:full`. | "Terminals use `node-pty` to run `docker exec -it`, so it needs the Windows path to the Docker CLI." |
| **`LSP: unsupported` badge** | Click a `.js`, `.ts`, or `.py` file (like `/src/index.js`); `/package.json` is JSON so it has no LSP. | "Language servers attach per language — switching to a JavaScript or Python file starts the containerized LSP." |
| **`Workspace is busy` (`429`)** | Wait 2–3 seconds for the previous Run to finish (max 2 concurrent runs per workspace). | "We cap concurrent runs per workspace so one user can't exhaust container slots." |
| **Offline Run rejects `import ... from 'lodash'`** | Remove the npm import or use the **Run** button in Docker (still no network, only built-in/relative files). | "Offline mode supports relative workspace imports only and intentionally blocks external packages and network calls." |
