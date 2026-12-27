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

    // Sync to active container bind mount if running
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
    await containerManager.spawnEnvironment(req.params.id, template, files);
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

workspacesRouter.post('/:id/run', (_req, res) => {
  res.status(503).json({
    error: 'Code execution is available in Phase 2.',
  });
});

workspacesRouter.get('/:id/sessions', async (req, res, next) => {
  try {
    const sessions = await listExecutionSessions(req.params.id);
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
});
