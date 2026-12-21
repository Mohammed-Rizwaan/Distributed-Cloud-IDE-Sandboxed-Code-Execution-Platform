import path from 'node:path';
import { Router } from 'express';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { User } from '../models/User.js';
import { sanitizeUser } from '../services/authService.js';
import { disconnectUserFromWorkspace } from '../ws/wsRouter.js';
import {
  addWorkspaceCollaborator,
  createWorkspace,
  deleteWorkspace,
  deleteWorkspaceFile,
  getTemplateBySlug,
  getWorkspace,
  isWorkspaceMember,
  isWorkspaceOwner,
  listExecutionSessions,
  listWorkspaceFiles,
  listWorkspaces,
  normalizeWorkspacePath,
  recordExecutionSession,
  removeWorkspaceCollaborator,
  renameWorkspaceFile,
  updateWorkspace,
  upsertWorkspaceFile,
} from '../services/workspaceStore.js';
import { containerManager } from '../services/containerManager.js';
import { ptyManager } from '../services/ptyManager.js';
import { normalizeLF, yjsRelay } from '../ws/yjsRelay.js';

export const workspacesRouter = Router();
workspacesRouter.use(requireAuth);

async function loadAuthorizedWorkspace(req, res, { ownerOnly = false } = {}) {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    res.status(400).json({ error: 'Invalid workspace ID' });
    return null;
  }
  const workspace = await getWorkspace(req.params.id);
  if (!workspace) {
    res.status(404).json({ error: 'Workspace not found' });
    return null;
  }
  if (ownerOnly) {
    if (!isWorkspaceOwner(workspace, req.user.id)) {
      res.status(403).json({ error: 'Only the workspace owner can perform this action' });
      return null;
    }
  } else if (!isWorkspaceMember(workspace, req.user.id)) {
    res.status(403).json({ error: 'You do not have access to this workspace' });
    return null;
  }
  return workspace;
}

/**
 * Resolves a workspace file path into a safe Docker exec argument array.
 * Supports Node (.js, .mjs, .cjs), TypeScript (.ts, .mts, .cts), Python (.py),
 * C++ (.cpp, .cc, .cxx), and package.json (`npm start`).
 * No `.jsx`, no shell string interpolation.
 */
export function resolveRunCommand(rawFilePath) {
  const norm = normalizeWorkspacePath(rawFilePath);
  const rel = norm.replace(/^\/+/, '');
  const base = path.posix.basename(rel);
  const ext = path.posix.extname(rel).toLowerCase();

  if (base === 'package.json') {
    const dir = path.posix.dirname(rel);
    return dir && dir !== '.'
      ? ['npm', '--prefix', dir, 'start']
      : ['npm', 'start'];
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return ['node', rel];
  }
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
    return ['node', '--experimental-strip-types', rel];
  }
  if (ext === '.py') {
    return ['python3', rel];
  }
  if (ext === '.cpp' || ext === '.cc' || ext === '.cxx') {
    return [
      'sh',
      '-c',
      'out="/workspace/.cloudide-run-$$.out"; g++ -std=c++17 -O2 "$1" -o "$out" && "$out"; rc=$?; rm -f "$out"; exit $rc',
      'cpp-run',
      rel,
    ];
  }

  throw new Error(
    `Unsupported file type "${base}". Runnable types: .js, .mjs, .cjs, .ts, .py, .cpp, package.json.`
  );
}

workspacesRouter.get('/', async (req, res, next) => {
  try {
    const workspaces = await listWorkspaces(req.user.id);
    res.json({ workspaces });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.post('/', async (req, res, next) => {
  try {
    const { name, description, templateSlug } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Workspace name is required' });
    }
    const result = await createWorkspace({
      name,
      description,
      templateSlug,
      ownerId: req.user.id,
    });
    res.status(201).json(result);
  } catch (err) {
    if (err.message?.startsWith('Unknown template')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

workspacesRouter.get('/:id', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    const files = await listWorkspaceFiles(req.params.id);
    const environment = containerManager.getEnvironment(req.params.id);
    res.json({ workspace, files, environment });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.patch('/:id', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res, { ownerOnly: true });
    if (!workspace) return;
    const name = String(req.body?.name || '').trim();
    if (!name || name.length > 80) {
      return res.status(400).json({ error: 'Workspace name must be 1-80 characters' });
    }
    const updated = await updateWorkspace(req.params.id, { name });
    res.json({ workspace: updated });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.delete('/:id', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res, { ownerOnly: true });
    if (!workspace) return;
    await ptyManager.killWorkspaceSessions(req.params.id);
    await containerManager.stopEnvironment(req.params.id);
    await containerManager.removeVolume(req.params.id);
    const deleted = await deleteWorkspace(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.get('/:id/collaborators', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res, { ownerOnly: true });
    if (!workspace) return;
    const ids = (workspace.collaboratorIds || []).filter((id) => mongoose.Types.ObjectId.isValid(id));
    const users = ids.length > 0 ? await User.find({ _id: { $in: ids } }).lean() : [];
    res.json({ collaborators: users.map(sanitizeUser) });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.post('/:id/collaborators', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res, { ownerOnly: true });
    if (!workspace) return;
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'Collaborator email is required' });
    }
    const targetUser = await User.findOne({ email }).lean();
    if (!targetUser) {
      return res.status(404).json({ error: 'No registered user found with that email' });
    }
    if (String(targetUser._id) === String(workspace.ownerId)) {
      return res.status(400).json({ error: 'Workspace owner already has full access' });
    }
    const updated = await addWorkspaceCollaborator(req.params.id, String(targetUser._id));
    res.status(201).json({ collaborator: sanitizeUser(targetUser), workspace: updated });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.delete('/:id/collaborators/:userId', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res, { ownerOnly: true });
    if (!workspace) return;
    const targetUserId = String(req.params.userId || '').trim();
    const updated = await removeWorkspaceCollaborator(req.params.id, targetUserId);
    disconnectUserFromWorkspace(req.params.id, targetUserId);
    res.json({ removed: true, workspace: updated });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.get('/:id/files', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    const files = await listWorkspaceFiles(req.params.id);
    res.json({ files });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.put('/:id/files', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    const { path: filePath, type, content, language } = req.body || {};
    const normContent = type === 'directory' ? '' : normalizeLF(content ?? '');
    const nodePreview = {
      path: normalizeWorkspacePath(filePath),
      type: type || 'file',
      content: normContent,
    };

    // Sync to active container volume FIRST so symlink/traversal/quota rejections never poison MongoDB
    if (containerManager.getEnvironment(req.params.id)) {
      const incomingBytes =
        nodePreview.type === 'directory' ? 0 : Buffer.byteLength(nodePreview.content, 'utf8');
      await containerManager.assertWorkspaceSizeWithinLimit(req.params.id, incomingBytes);
      await containerManager.writeNodeToContainer(req.params.id, nodePreview);
    }

    // Keep content and yjsState consistent (single source of truth across REST & collaboration)
    const yjsState =
      nodePreview.type === 'directory'
        ? null
        : yjsRelay.syncExternalWrite(req.params.id, nodePreview.path, normContent);

    const node = await upsertWorkspaceFile(req.params.id, {
      path: filePath,
      type,
      content: normContent,
      language,
      yjsState,
    });

    res.json({ file: node });
  } catch (err) {
    if (
      err.message?.includes('Invalid file path') ||
      err.message?.includes('File path') ||
      err.message?.includes('Refusing to follow symlink')
    ) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

workspacesRouter.patch('/:id/files/rename', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    const { oldPath, newPath } = req.body || {};
    if (!oldPath || !newPath) {
      return res.status(400).json({ error: 'oldPath and newPath are required' });
    }
    // Cancel pending Yjs saves BEFORE renaming so the old file can never reappear
    yjsRelay.handleFileRenamed(req.params.id, oldPath, newPath);
    const updated = await renameWorkspaceFile(req.params.id, oldPath, newPath);
    if (containerManager.getEnvironment(req.params.id)) {
      await containerManager.renamePathInContainer(req.params.id, oldPath, newPath);
    }
    res.json({ file: updated });
  } catch (err) {
    if (
      err.message?.includes('Invalid') ||
      err.message?.includes('Source file not found') ||
      err.message?.includes('Refusing to follow symlink')
    ) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

workspacesRouter.delete('/:id/files', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    const targetPath = req.query.path || req.body?.path;
    // Cancel pending Yjs saves BEFORE deleting so the old file can never reappear
    yjsRelay.handleFileDeleted(req.params.id, targetPath);
    const deletedCount = await deleteWorkspaceFile(req.params.id, targetPath);
    if (containerManager.getEnvironment(req.params.id)) {
      await containerManager.deletePathInContainer(req.params.id, targetPath);
    }
    res.json({ deletedCount });
  } catch (err) {
    if (
      err.message?.includes('Invalid file path') ||
      err.message?.includes('File path') ||
      err.message?.includes('Refusing to traverse symlink')
    ) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

workspacesRouter.post('/:id/container/start', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    const template = await getTemplateBySlug(workspace.templateSlug);
    const files = await listWorkspaceFiles(req.params.id);
    await containerManager.spawnEnvironment(req.params.id, template, files, {
      ownerId: workspace.ownerId,
    });
    const safeEnv = containerManager.getEnvironment(req.params.id);
    const updated = await updateWorkspace(req.params.id, {
      status: 'running',
      containerId: safeEnv.containerId,
      containerMode: 'docker',
      lastAccessedAt: new Date().toISOString(),
    });
    res.json({ workspace: updated, environment: safeEnv });
  } catch (err) {
    if (/Docker Engine is unavailable|Sandbox image/i.test(err.message || '')) {
      return res.status(503).json({ error: err.message });
    }
    next(err);
  }
});

workspacesRouter.post('/:id/container/stop', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    await ptyManager.killWorkspaceSessions(req.params.id);
    await containerManager.stopEnvironment(req.params.id);
    const updated = await updateWorkspace(req.params.id, {
      status: 'stopped',
      containerId: null,
    });
    res.json({ workspace: updated });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.post('/:id/container/restart', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    await ptyManager.killWorkspaceSessions(req.params.id);
    const template = await getTemplateBySlug(workspace.templateSlug);
    const files = await listWorkspaceFiles(req.params.id);
    await containerManager.restartEnvironment(req.params.id, template, files, {
      ownerId: workspace.ownerId,
    });
    const safeEnv = containerManager.getEnvironment(req.params.id);
    const updated = await updateWorkspace(req.params.id, {
      status: 'running',
      containerId: safeEnv.containerId,
      containerMode: 'docker',
      lastAccessedAt: new Date().toISOString(),
    });
    res.json({ workspace: updated, environment: safeEnv });
  } catch (err) {
    if (/Docker Engine is unavailable|Sandbox image/i.test(err.message || '')) {
      return res.status(503).json({ error: err.message });
    }
    next(err);
  }
});

/**
 * POST /api/workspaces/:id/run
 * Streams NDJSON events (`stdout`, `stderr`, `done`, `error`) from a one-off ephemeral
 * Docker container sharing the workspace volume.
 */
workspacesRouter.post('/:id/run', async (req, res, next) => {
  let cmdArray;
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;

    const filePath = req.body?.filePath;
    if (!filePath || typeof filePath !== 'string') {
      return res.status(400).json({ error: 'filePath is required' });
    }

    try {
      cmdArray = resolveRunCommand(filePath);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const template = await getTemplateBySlug(workspace.templateSlug);
    const files = await listWorkspaceFiles(req.params.id);
    const wsEnv = await containerManager.spawnEnvironment(req.params.id, template, files, {
      ownerId: workspace.ownerId,
    });

    // Soft workspace size check before starting a Run
    await containerManager.assertWorkspaceSizeWithinLimit(req.params.id, 0);

    const startedAt = new Date().toISOString();
    const timeoutMs = req.body?.timeoutMs ? Number(req.body.timeoutMs) : undefined;
    const maxOutputBytes = req.body?.maxOutputBytes ? Number(req.body.maxOutputBytes) : undefined;

    // Path A: delegate to internal runner microservice when RUNNER_URL is configured
    if (env.runnerUrl) {
      const runnerRes = await fetch(`${env.runnerUrl}/run`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Runner-Token': env.runnerToken,
        },
        body: JSON.stringify({
          workspaceId: req.params.id,
          filePath,
          timeoutMs,
          maxOutputBytes,
        }),
      });

      if (!runnerRes.ok) {
        const errBody = await runnerRes.json().catch(() => ({}));
        return res.status(runnerRes.status).json({
          error: errBody.error || `Runner error (${runnerRes.status})`,
        });
      }

      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const reader = runnerRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let stdoutAcc = '';
      let stderrAcc = '';
      let doneEv = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (!res.writableEnded && !res.destroyed) res.write(text);
        buf += text;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'stdout' && stdoutAcc.length < 16384) stdoutAcc += ev.data;
            else if (ev.type === 'stderr' && stderrAcc.length < 16384) stderrAcc += ev.data;
            else if (ev.type === 'done') doneEv = ev;
          } catch {}
        }
      }

      if (doneEv) {
        await recordExecutionSession({
          workspaceId: req.params.id,
          containerId: wsEnv.containerId,
          mode: 'docker',
          status: doneEv.timedOut ? 'timeout' : doneEv.exitCode === 0 ? 'completed' : 'failed',
          command: doneEv.command || cmdArray.join(' '),
          exitCode: doneEv.exitCode,
          stdout: stdoutAcc.slice(0, 16384),
          stderr: stderrAcc.slice(0, 16384),
          durationMs: doneEv.durationMs,
          startedAt,
          endedAt: new Date().toISOString(),
        });
      }
      res.end();
      return;
    }

    // Path B: direct local Docker execution when RUNNER_URL is unset
    const wsRuns = containerManager.activeRunCounts.get(String(req.params.id)) || 0;
    if (containerManager.totalActiveRuns >= env.maxTotalRuns) {
      return res.status(429).json({
        error: 'Server is busy: maximum concurrent runs reached. Please try again shortly.',
      });
    }
    if (wsRuns >= env.maxRunsPerWorkspace) {
      return res.status(429).json({
        error: 'Workspace is busy: maximum concurrent runs reached. Please wait for an active run to finish.',
      });
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (obj) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify(obj)}\n`);
      }
    };

    const result = await containerManager.runInEphemeralContainer(
      req.params.id,
      template,
      cmdArray,
      {
        timeoutMs,
        maxOutputBytes,
        onStdout: (data) => writeEvent({ type: 'stdout', data }),
        onStderr: (data) => writeEvent({ type: 'stderr', data }),
      }
    );

    await recordExecutionSession({
      workspaceId: req.params.id,
      containerId: wsEnv.containerId,
      mode: 'docker',
      status: result.timedOut ? 'timeout' : result.exitCode === 0 ? 'completed' : 'failed',
      command: cmdArray.join(' '),
      exitCode: result.exitCode,
      stdout: result.stdout.slice(0, 16384),
      stderr: result.stderr.slice(0, 16384),
      durationMs: result.durationMs,
      startedAt,
      endedAt: new Date().toISOString(),
    });

    writeEvent({
      type: 'done',
      command: cmdArray.join(' '),
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      outputLimitExceeded: result.outputLimitExceeded,
      oomKilled: result.oomKilled,
      containerStartupMs: result.containerStartupMs,
      durationMs: result.durationMs,
    });
    res.end();
  } catch (err) {
    if (res.headersSent) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify({ type: 'error', error: err.message || 'Execution failed' })}\n`);
        res.end();
      }
      return;
    }
    if (err.status === 413 || err.status === 429) {
      return res.status(err.status).json({ error: err.message });
    }
    if (/Docker Engine is unavailable|Sandbox image/i.test(err.message || '')) {
      return res.status(503).json({ error: err.message });
    }
    next(err);
  }
});

workspacesRouter.get('/:id/sessions', async (req, res, next) => {
  try {
    const workspace = await loadAuthorizedWorkspace(req, res);
    if (!workspace) return;
    const sessions = await listExecutionSessions(req.params.id);
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
});
