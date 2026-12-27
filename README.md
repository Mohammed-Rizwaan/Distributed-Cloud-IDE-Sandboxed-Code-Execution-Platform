# Distributed Cloud IDE & Sandboxed Code Execution Platform

A browser-based, low-latency cloud integrated development environment (IDE) featuring Monaco Editor with Language Server Protocol (LSP) intelligence, virtualized file tree, interactive WebSocket PTY terminal (`xterm.js`), real-time multi-user pair programming via Yjs CRDTs, sub-second script execution with incremental streaming, offline WebAssembly execution fallbacks, and hardened ephemeral container sandboxing behind Nginx sticky WebSocket routing.

## Architecture
- **Frontend (`frontend/`):** React 18, Vite, `@monaco-editor/react`, `VirtualizedFileTree`, `@xterm/xterm` + `@xterm/addon-fit`, `yjs` CRDT collaboration client, native WebAssembly + Web Worker offline fallback.
- **Backend (`backend/`):** Node.js 22, Express, Mongoose (MongoDB with automatic in-memory fallback), WebSocket multiplexer (`/ws/pty`, `/ws/lsp`, `/ws/yjs`, `/ws/exec`), Docker Engine API `ContainerManager` (with hardened `local-sandbox` fallback), sub-second `node:vm` script runner, automated security auditor.
- **Sandbox (`sandbox/`):** Hardened non-root `Dockerfile.sandbox` and OCI `seccomp-profile.json` blocking container-escape syscalls.
- **Deployment:** `docker-compose.yml`, `nginx.conf` (sticky WebSocket routing with `ip_hash`), and `.github/workflows/ci.yml`.
- **Docs:** [WORK_DISTRIBUTION.md](docs/WORK_DISTRIBUTION.md)

## Quick Start

### Backend
```powershell
cd backend
npm install
npm run dev
```

### Frontend
```powershell
cd frontend
npm install
npm run dev
```

### Testing
```powershell
cd backend
npm test
```

### Production Build
```powershell
cd frontend
npm run build
```

### Docker Compose Deployment
```powershell
docker compose up --build
```
The platform is exposed via Nginx on `http://localhost:8080` with sticky WebSocket upgrade routing on `/ws/`.
