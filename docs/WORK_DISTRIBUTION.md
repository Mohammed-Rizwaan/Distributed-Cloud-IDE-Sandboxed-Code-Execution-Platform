# Work Distribution Document — Project 2
**Project:** Distributed Cloud IDE & Sandboxed Code Execution Platform  
**Team Size:** 3 Members  
**Compliance:** Zaalima SOP v1.1

## Team Members & Branch Ownership

| Member | GitHub | Email | Role | Branch |
| :--- | :--- | :--- | :--- | :--- |
| **Mohammed Rizwaan** | `Mohammed-Rizwaan` | `pakali.rizwaan@gmail.com` | Team Lead — Backend Architecture, Container Lifecycle, Security, DevOps, Testing | `feat/rizwaan-backend-infra` |
| **Thoufiq** | `thoufiq3003` | `thoufiq6588@gmail.com` | Frontend Architecture, Monaco Editor, Virtualized File Tree, xterm.js, Yjs/WASM UI | `feat/thoufiq-frontend-ide` |
| **Tejashwini Reddy** | `Tejashwinireddy11` | `tejashwinireddygopu@gmail.com` | MongoDB Schemas, Environment Templates, JSDoc Documentation, UI/UX Design, QA | `feat/tejashwini-schemas-docs` |

## Week-wise Task Allocation

### Week 1 — Foundation, Schemas & Editor Core
- **Mohammed Rizwaan:** Git repository & branch setup, Express server architecture, Docker Engine API `ContainerManager` with local sandbox fallback, automated `node:test` suite.
- **Thoufiq:** React 18 + Vite scaffold, Monaco Editor integration with multi-file tab switching & syntax highlighting, virtualized file tree explorer.
- **Tejashwini Reddy:** MongoDB schemas (`Workspace`, `FileNode`, `EnvironmentTemplate`, `ExecutionSession`), environment template seeds, JSDoc documentation, dark IDE theme/UX.

### Week 2 — Interactive Terminal & Container Sandboxing (Mid Review)
- **Mohammed Rizwaan:** WebSocket PTY multiplexing (`node-pty` / Docker exec stream), Linux cgroups/namespaces/seccomp enforcement, resource exhaustion tests.
- **Thoufiq:** `xterm.js` terminal component with bidirectional `stdin`/`stdout`/`stderr` & resize handling.
- **Tejashwini Reddy:** Terminal session persistence schema, QA validation of Mid-Review deliverables, Work Distribution & Mid-Review documentation.

### Week 3 — LSP, Sub-Second Runner & CRDT Collaboration
- **Mohammed Rizwaan:** LSP WebSocket proxy, sub-second script execution micro-service, Yjs WebSocket relay.
- **Thoufiq:** Monaco LSP client bindings, incremental log streaming panel, `y-monaco` live multi-cursor collaboration UI.
- **Tejashwini Reddy:** Multi-language template configurations, collaboration state persistence, integration QA.

### Week 4 — WASM Fallback, Security Audit & Packaging (Final Review)
- **Mohammed Rizwaan:** Security audit (container escape & lateral network traversal), `docker-compose.yml`, `nginx.conf` sticky WebSocket routing, latency benchmarks.
- **Thoufiq:** Client-side WebAssembly offline execution fallback in React, final UI polish.
- **Tejashwini Reddy:** Final documentation (`SECURITY_AUDIT.md`, `BENCHMARKS.md`), JSDoc completeness check, end-to-end QA sign-off.
