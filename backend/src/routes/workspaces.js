import { Router } from 'express';
import {
  createWorkspace,
  deleteWorkspace,
  deleteWorkspaceFile,
  getTemplateBySlug,
  getWorkspace,
  listExecutionSessions,
  listWorkspaceFiles,
  listWorkspaces,
  recordExecutionSession,
  updateWorkspace,
  upsertWorkspaceFile,
} from '../services/workspaceStore.js';
import { containerManager } from '../services/containerManager.js';

export const workspacesRouter = Router();

workspacesRouter.get('/', async (req, res, next) => {
  try {
    const workspaces = await listWorkspaces(req.query.ownerId);
    res.json({ workspaces });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.post('/', async (req, res, next) => {
  try {
    const { name, description, templateSlug, ownerId } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Workspace name is required' });
    }
    const result = await createWorkspace({ name, description, templateSlug, ownerId });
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
    const workspace = await getWorkspace(req.params.id);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    const files = await listWorkspaceFiles(req.params.id);
    const environment = containerManager.getEnvironment(req.params.id);
    res.json({ workspace, files, environment });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.delete('/:id', async (req, res, next) => {
  try {
    await containerManager.stopEnvironment(req.params.id);
    const deleted = await deleteWorkspace(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.get('/:id/files', async (req, res, next) => {
  try {
    const workspace = await getWorkspace(req.params.id);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    const files = await listWorkspaceFiles(req.params.id);
    res.json({ files });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.put('/:id/files', async (req, res, next) => {
  try {
    const workspace = await getWorkspace(req.params.id);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    const { path: filePath, type, content, language } = req.body || {};
    const node = await upsertWorkspaceFile(req.params.id, {
      path: filePath,
      type,
      content,
      language,
    });

    // Sync to active container if running
    if (containerManager.getEnvironment(req.params.id)) {
      await containerManager.syncFiles(req.params.id, [node]);
    }

    res.json({ file: node });
  } catch (err) {
    if (err.message?.includes('Invalid file path') || err.message?.includes('File path')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

workspacesRouter.delete('/:id/files', async (req, res, next) => {
  try {
    const workspace = await getWorkspace(req.params.id);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    const targetPath = req.query.path || req.body?.path;
    const deletedCount = await deleteWorkspaceFile(req.params.id, targetPath);
    res.json({ deletedCount });
  } catch (err) {
    if (err.message?.includes('Invalid file path') || err.message?.includes('File path')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

workspacesRouter.post('/:id/container/start', async (req, res, next) => {
  try {
    const workspace = await getWorkspace(req.params.id);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    const template = await getTemplateBySlug(workspace.templateSlug);
    const files = await listWorkspaceFiles(req.params.id);
    const envRecord = await containerManager.spawnEnvironment(req.params.id, template, files);
    const updated = await updateWorkspace(req.params.id, {
      status: 'running',
      containerId: envRecord.containerId,
      containerMode: envRecord.mode,
      lastAccessedAt: new Date().toISOString(),
    });
    res.json({ workspace: updated, environment: envRecord });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.post('/:id/container/stop', async (req, res, next) => {
  try {
    const workspace = await getWorkspace(req.params.id);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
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

workspacesRouter.post('/:id/run', async (req, res, next) => {
  try {
    const workspace = await getWorkspace(req.params.id);
    if (!workspace) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    const template = await getTemplateBySlug(workspace.templateSlug);
    const files = await listWorkspaceFiles(req.params.id);
    const envRecord = await containerManager.spawnEnvironment(req.params.id, template, files);
    await updateWorkspace(req.params.id, {
      status: 'running',
      containerId: envRecord.containerId,
      containerMode: envRecord.mode,
      lastAccessedAt: new Date().toISOString(),
    });

    const command = (req.body?.command && String(req.body.command).trim()) || template.defaultCommand;
    const startedAt = new Date().toISOString();
    const result = await containerManager.execCommand(req.params.id, command, {
      timeoutMs: req.body?.timeoutMs,
    });

    const session = await recordExecutionSession({
      workspaceId: req.params.id,
      containerId: envRecord.containerId,
      mode: result.mode,
      status: result.timedOut ? 'timeout' : result.exitCode === 0 ? 'completed' : 'failed',
      command,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
      startedAt,
      endedAt: new Date().toISOString(),
    });

    res.json({ result, session });
  } catch (err) {
    next(err);
  }
});

workspacesRouter.get('/:id/sessions', async (req, res, next) => {
  try {
    const sessions = await listExecutionSessions(req.params.id);
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
});
