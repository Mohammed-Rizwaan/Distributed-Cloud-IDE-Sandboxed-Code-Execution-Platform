import path from 'node:path';
import { EnvironmentTemplate } from '../models/EnvironmentTemplate.js';
import { Workspace } from '../models/Workspace.js';
import { FileNode } from '../models/FileNode.js';
import { ExecutionSession } from '../models/ExecutionSession.js';
import { DEFAULT_TEMPLATES } from './templates.js';

/**
 * Normalizes a workspace file path to POSIX format starting with '/'.
 * Rejects path traversal attempts.
 *
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeWorkspacePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('File path must be a non-empty string');
  }
  const posix = rawPath.replace(/\\/g, '/').trim();
  const segments = posix.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    throw new Error('Invalid file path: traversal is not allowed');
  }
  const normalized = path.posix.normalize(posix.startsWith('/') ? posix : `/${posix}`);
  if (!normalized.startsWith('/')) {
    throw new Error('Invalid file path: traversal is not allowed');
  }
  return normalized;
}

/**
 * Infers Monaco language identifier from a file extension.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function inferLanguage(filePath) {
  const ext = path.posix.extname(filePath).toLowerCase();
  const map = {
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.jsx': 'javascript',
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.json': 'json',
    '.py': 'python',
    '.cpp': 'cpp',
    '.cc': 'cpp',
    '.h': 'cpp',
    '.c': 'c',
    '.html': 'html',
    '.css': 'css',
    '.md': 'markdown',
    '.sh': 'shell',
    '.yml': 'yaml',
    '.yaml': 'yaml',
  };
  return map[ext] || 'plaintext';
}

/**
 * Seeds default environment templates into MongoDB idempotently.
 *
 * @returns {Promise<void>}
 */
export async function seedTemplates() {
  for (const tpl of DEFAULT_TEMPLATES) {
    await EnvironmentTemplate.updateOne(
      { slug: tpl.slug },
      { $setOnInsert: tpl },
      { upsert: true }
    );
  }
}

/**
 * Lists all available execution environment templates.
 *
 * @returns {Promise<Array>}
 */
export async function listTemplates() {
  return EnvironmentTemplate.find().lean();
}

/**
 * Retrieves a single template by slug.
 *
 * @param {string} slug
 * @returns {Promise<object|null>}
 */
export async function getTemplateBySlug(slug) {
  return EnvironmentTemplate.findOne({ slug }).lean();
}

/**
 * Creates missing parent directory nodes for a given file path.
 *
 * @param {string} workspaceId
 * @param {string} filePath
 * @returns {Promise<void>}
 */
async function ensureParentDirectories(workspaceId, filePath) {
  const parts = filePath.split('/').filter(Boolean);
  parts.pop();
  let current = '';
  for (const part of parts) {
    const parentPath = current || '/';
    current = `${current}/${part}`;
    await upsertFileNodeInternal(workspaceId, {
      path: current,
      name: part,
      parentPath,
      type: 'directory',
      language: 'plaintext',
      content: '',
    });
  }
}

async function upsertFileNodeInternal(workspaceId, node) {
  const content = node.type === 'file' ? String(node.content ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n') : '';
  const sizeBytes = node.type === 'file' ? Buffer.byteLength(content, 'utf8') : 0;
  const setFields = {
    name: node.name,
    parentPath: node.parentPath,
    type: node.type,
    language: node.language || 'plaintext',
    content,
    sizeBytes,
  };
  if (node.yjsState !== undefined) {
    setFields.yjsState = node.yjsState;
  }
  return FileNode.findOneAndUpdate(
    { workspaceId, path: node.path },
    { $set: setFields },
    { upsert: true, returnDocument: 'after' }
  ).lean();
}

/**
 * Creates a new project workspace and populates it with its template's starter files.
 *
 * @param {{ name: string, description?: string, templateSlug?: string, ownerId?: string }} input
 * @returns {Promise<{ workspace: object, files: Array }>}
 */
export async function createWorkspace({
  name,
  description = '',
  templateSlug = 'node-22',
  ownerId,
}) {
  if (!ownerId || typeof ownerId !== 'string') {
    throw new Error('ownerId is required');
  }
  const template = await getTemplateBySlug(templateSlug);
  if (!template) {
    throw new Error(`Unknown template: ${templateSlug}`);
  }

  const doc = await Workspace.create({
    name: name.trim(),
    description,
    ownerId,
    templateSlug,
    containerMode: 'docker',
  });
  const workspace = doc.toObject();
  const workspaceId = String(workspace._id);

  for (const starter of template.starterFiles) {
    const norm = normalizeWorkspacePath(starter.path);
    await ensureParentDirectories(workspaceId, norm);
    await upsertFileNodeInternal(workspaceId, {
      path: norm,
      name: path.posix.basename(norm),
      parentPath: path.posix.dirname(norm),
      type: 'file',
      language: starter.language || inferLanguage(norm),
      content: starter.content,
    });
  }

  const files = await listWorkspaceFiles(workspaceId);
  return { workspace, files };
}

export function isWorkspaceOwner(workspace, userId) {
  if (!workspace || !userId) return false;
  return String(workspace.ownerId) === String(userId);
}

export function isWorkspaceMember(workspace, userId) {
  if (!workspace || !userId) return false;
  if (isWorkspaceOwner(workspace, userId)) return true;
  return Array.isArray(workspace.collaboratorIds) &&
    workspace.collaboratorIds.some((id) => String(id) === String(userId));
}

/**
 * Lists all workspaces owned by or shared with the given user.
 *
 * @param {string} userId
 * @returns {Promise<Array>}
 */
export async function listWorkspaces(userId) {
  if (!userId) return [];
  return Workspace.find({
    $or: [{ ownerId: String(userId) }, { collaboratorIds: String(userId) }],
  })
    .sort({ updatedAt: -1 })
    .lean();
}

export async function addWorkspaceCollaborator(workspaceId, collaboratorUserId) {
  return Workspace.findByIdAndUpdate(
    workspaceId,
    { $addToSet: { collaboratorIds: String(collaboratorUserId) } },
    { returnDocument: 'after' }
  ).lean();
}

export async function removeWorkspaceCollaborator(workspaceId, collaboratorUserId) {
  return Workspace.findByIdAndUpdate(
    workspaceId,
    { $pull: { collaboratorIds: String(collaboratorUserId) } },
    { returnDocument: 'after' }
  ).lean();
}

/**
 * Retrieves a workspace by ID.
 *
 * @param {string} workspaceId
 * @returns {Promise<object|null>}
 */
export async function getWorkspace(workspaceId) {
  return Workspace.findById(workspaceId).lean();
}

/**
 * Updates workspace metadata or container runtime state.
 *
 * @param {string} workspaceId
 * @param {object} patch
 * @returns {Promise<object|null>}
 */
export async function updateWorkspace(workspaceId, patch) {
  return Workspace.findByIdAndUpdate(workspaceId, { $set: patch }, { new: true }).lean();
}

/**
 * Deletes a workspace and all associated file nodes.
 *
 * @param {string} workspaceId
 * @returns {Promise<boolean>}
 */
export async function deleteWorkspace(workspaceId) {
  const res = await Workspace.deleteOne({ _id: workspaceId });
  await FileNode.deleteMany({ workspaceId });
  return res.deletedCount > 0;
}

/**
 * Lists all file and directory nodes for a workspace, sorted directories-first then alphabetically.
 *
 * @param {string} workspaceId
 * @returns {Promise<Array>}
 */
export async function listWorkspaceFiles(workspaceId) {
  const nodes = await FileNode.find({ workspaceId }).lean();
  return nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
}

/**
 * Creates or updates a file or directory node inside a workspace.
 *
 * @param {string} workspaceId
 * @param {{ path: string, type?: 'file'|'directory', content?: string, language?: string }} input
 * @returns {Promise<object>}
 */
export async function upsertWorkspaceFile(workspaceId, { path: rawPath, type = 'file', content = '', language, yjsState }) {
  const norm = normalizeWorkspacePath(rawPath);
  if (norm === '/') {
    throw new Error('Cannot overwrite root directory');
  }
  await ensureParentDirectories(workspaceId, norm);
  return upsertFileNodeInternal(workspaceId, {
    path: norm,
    name: path.posix.basename(norm),
    parentPath: path.posix.dirname(norm),
    type,
    language: type === 'directory' ? 'plaintext' : (language || inferLanguage(norm)),
    content: type === 'directory' ? '' : content,
    yjsState,
  });
}

/**
 * Deletes a file or directory (recursively) from a workspace.
 *
 * @param {string} workspaceId
 * @param {string} rawPath
 * @returns {Promise<number>} Number of deleted nodes
 */
export async function deleteWorkspaceFile(workspaceId, rawPath) {
  const norm = normalizeWorkspacePath(rawPath);
  const prefix = `${norm}/`;
  const res = await FileNode.deleteMany({
    workspaceId,
    $or: [{ path: norm }, { path: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } }],
  });
  return res.deletedCount || 0;
}

/**
 * Renames a file or directory (and updates child node paths if directory) in MongoDB.
 *
 * @param {string} workspaceId
 * @param {string} oldRawPath
 * @param {string} newRawPath
 * @returns {Promise<object>}
 */
export async function renameWorkspaceFile(workspaceId, oldRawPath, newRawPath) {
  const oldNorm = normalizeWorkspacePath(oldRawPath);
  const newNorm = normalizeWorkspacePath(newRawPath);
  if (oldNorm === '/' || newNorm === '/') {
    throw new Error('Cannot rename root directory');
  }
  if (oldNorm === newNorm) {
    const existing = await FileNode.findOne({ workspaceId, path: oldNorm }).lean();
    if (!existing) throw new Error('Source file not found');
    return existing;
  }

  const target = await FileNode.findOne({ workspaceId, path: oldNorm }).lean();
  if (!target) {
    throw new Error('Source file not found');
  }

  await ensureParentDirectories(workspaceId, newNorm);

  if (target.type === 'directory') {
    const prefix = `${oldNorm}/`;
    const children = await FileNode.find({
      workspaceId,
      path: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` },
    }).lean();

    for (const child of children) {
      const updatedPath = `${newNorm}${child.path.slice(oldNorm.length)}`;
      await FileNode.updateOne(
        { _id: child._id },
        {
          $set: {
            path: updatedPath,
            name: path.posix.basename(updatedPath),
            parentPath: path.posix.dirname(updatedPath),
          },
        }
      );
    }
  }

  const updated = await FileNode.findOneAndUpdate(
    { _id: target._id },
    {
      $set: {
        path: newNorm,
        name: path.posix.basename(newNorm),
        parentPath: path.posix.dirname(newNorm),
        language: target.type === 'directory' ? 'plaintext' : inferLanguage(newNorm),
      },
    },
    { returnDocument: 'after' }
  ).lean();

  return updated;
}

/**
 * Records an execution session log.
 *
 * @param {object} session
 * @returns {Promise<object>}
 */
export async function recordExecutionSession(session) {
  const doc = await ExecutionSession.create(session);
  return doc.toObject();
}

/**
 * Lists recent execution sessions for a workspace.
 *
 * @param {string} workspaceId
 * @returns {Promise<Array>}
 */
export async function listExecutionSessions(workspaceId) {
  return ExecutionSession.find({ workspaceId }).sort({ startedAt: -1 }).limit(20).lean();
}
