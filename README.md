# Distributed Cloud IDE & Sandboxed Code Execution Platform

A browser-based, zero-latency cloud integrated development environment (IDE) with ephemeral isolated execution environments, virtualized file explorer, Monaco Editor, WebSocket PTY terminal multiplexing, Language Server Protocol (LSP) intelligence, and Yjs CRDT pair-programming.

## Architecture
- **Frontend (`frontend/`):** React 18, Vite, Monaco Editor, virtualized file tree, `xterm.js`, Yjs CRDT client, WebAssembly offline runner.
- **Backend (`backend/`):** Node.js 22, Express, Mongoose (MongoDB with automatic in-memory fallback), WebSocket multiplexer (`/ws/pty`, `/ws/lsp`, `/ws/yjs`), Docker Engine API `ContainerManager` (with local sandbox fallback).
- **Sandbox (`sandbox/`):** Hardened runtime definitions, seccomp profile, cgroups/namespace resource limits.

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

### Tests
```powershell
cd backend
npm test
```
