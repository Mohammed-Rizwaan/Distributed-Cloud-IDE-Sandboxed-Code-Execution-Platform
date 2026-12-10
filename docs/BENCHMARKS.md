# End-to-End Latency Benchmarks (Through Nginx)

**Measured On:** 2026-12-27T19:37:24.873Z  
**Target:** `http://127.0.0.1:8080` (full path: Nginx → backend → MongoDB / runner → Docker)  
**Machine:** win32 10.0.26300 (x64) · AMD Ryzen 7 7435HS                              (16 cores) · 15.8 GB RAM · Node v22.23.2  
**Reproduce:** `node scripts/benchmark-e2e.mjs`

| Workload | Samples | Cold (ms) | Warm p50 (ms) | Warm p95 (ms) |
| :--- | ---: | ---: | ---: | ---: |
| `GET /api/health` | 20 | 101.5 | 12.5 | 14.7 |
| File save (`PUT /api/workspaces/:id/files`) | 10 | 432.3 | 404.7 | 480.9 |
| Ephemeral Run (`POST /api/workspaces/:id/run` via runner) | 8 | 2248.5 | 1900.5 | 2461.9 |

> Every number above was measured live through the Docker Compose Nginx reverse proxy on `127.0.0.1:8080`, with real MongoDB and real hardened Docker containers. No mocks or in-memory fallbacks.
