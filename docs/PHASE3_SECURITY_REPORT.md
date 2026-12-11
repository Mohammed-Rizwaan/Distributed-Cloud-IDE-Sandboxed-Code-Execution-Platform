# Phase 3 Sandbox Security Report

**Measured Against:** Real Docker Desktop (WSL2) + Real MongoDB (`cloud-ide-test`) + `cloudide-sandbox:latest` (`cloudide.scope=test`)  
**Command:** `node --test backend/test/phase3.sandbox-proof.test.js` (`PHASE3_EXIT:0`, `67.8s`)

## Results Matrix

| Control / Attack | Result | Real Evidence |
| :--- | :--- | :--- |
| Zombie reaping (`HostConfig.Init: true`) | **PASS** | PID 1 inside container is `docker-init` (`tini`) after adding `rt_sigtimedwait` to `sandbox/seccomp-profile.json` |
| Empty-env detached child escape (`env: {}`, `detached: true`) | **PASS** | Timed out (`exit=124`), entire one-off container destroyed, `remainingRunContainers: 0`, startup `344 ms` |
| Infinite CPU loop | **PASS** | Timed out (`exit=124`), next Run succeeded (`exit=0`), startup `357 ms` |
| Memory bomb (`320 MB` vs `256 MB` limit) | **PASS** | Killed by cgroup OOM (`exit=137`, `oomKilled: true`) |
| Memory bomb negative control (prod copy minus `Memory`/`MemorySwap`) | **VERIFIED** | Same `320 MB` allocation **succeeded** (`exit=0`, `oomKilled: false`, `ALLOCATED_OK=320MB`), proving the limit caused the stop |
| Fork bomb (Run container) | **PASS** | `FORK_FAILED=51` (contained by `PidsLimit: 64` + `nproc` ulimit) |
| Huge output flood | **PASS** | Stopped at `maxOutputBytes` (`outputLimitExceeded: true`, `exit=137`), container destroyed |
| Disk fill: `/tmp` (`3 x 25 MiB` vs `64 MiB` tmpfs) | **PASS** | Blocked with `ENOSPC` |
| Disk fill: `/workspace` single file (`36 MiB` vs `32 MiB` `fsize`) | **PASS** | Blocked with `EFBIG` |
| Workspace soft size limit (`10 x 10 MiB` = `100 MB`) | **PASS** | `PUT /files` and `POST /run` returned `413`; recovered (`200`) after deleting files |
| Outbound network (`1.1.1.1:80`) | **PASS** | Blocked with `ENETUNREACH` (`NetworkMode: none`) |
| Write to read-only rootfs (`/etc/pwn`) | **PASS** | Blocked with `EROFS` (`ReadonlyRootfs: true`) |
| Host/privileged file access (`/etc/shadow`) | **PASS** | Blocked with `EACCES` (non-root UID `1001:1001`) |
| Backend env var leaks (`MONGODB_URI`, `DOCKER_HOST`, secret token) | **PASS** | All `false` inside container |
| Cross-workspace file isolation | **PASS** | Workspace A cannot see Workspace B's `/workspace/only_in_b.txt` (`false`) |
| Concurrent Run limit (`MAX_RUNS_PER_WORKSPACE=2`) | **PASS** | 3rd concurrent run returned `429` (`Workspace is busy...`) |
| Container role separation & orphan cleanup | **PASS** | Workspace lookup ignored leftover `cloudide.role=run` container; `cleanupOrphans()` removed all `3` containers |
| Terminal disconnect cleanup of `sleep 300 &` | **PASS** | `sleepPid: 377` -> `SLEEP_GONE` after WebSocket close |
| Terminal fork & memory bombs + restart recovery | **PASS** | `POST /api/workspaces/:id/container/restart` returned `200`; next Run exited `0` |
| Post-attack health & leak check | **PASS** | `/api/health` returned `200` (`database: ok`, `docker: ok`); `0` leftover containers/volumes |

## Known Limits
1. **Docker Desktop disk quota:** Docker Desktop's default volume driver does not enforce hard per-volume disk quotas (`--storage-opt size=...`). Mitigations are:
   - Single-file `fsize` ulimit (`32 MiB`)
   - `/tmp` RAM-backed tmpfs cap (`64 MiB`), `/var/tmp` (`16 MiB`)
   - Soft `100 MB` check before IDE saves and Runs (`413` when exceeded; `DELETE` stays allowed)
   - **Limit:** A process running inside the **Terminal** can still write multiple files under `32 MiB` each past the `100 MB` soft limit until the next save/Run check runs.
2. **Ephemeral Run startup overhead:** Creating, attaching, and starting a fresh container per Run took **`344–455 ms`** in tests on this Windows Docker Desktop machine.
3. **Authentication & ownership:** Not yet implemented (no login; backend binds to `127.0.0.1` with strict `Origin` allowlist during dev).
4. **LSP & Yjs:** LSP is still handwritten; Yjs lacks `y-monaco` live multi-cursor binding and MongoDB persistence.
5. **Terminal files:** Files created/edited in the Terminal are not synced back to MongoDB.
