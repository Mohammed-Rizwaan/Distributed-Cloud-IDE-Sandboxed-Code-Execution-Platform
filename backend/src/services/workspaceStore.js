import crypto from 'node:crypto';
import path from 'node:path';
import { isMemoryMode } from '../config/db.js';
import { EnvironmentTemplate } from '../models/EnvironmentTemplate.js';
import { Workspace } from '../models/Workspace.js';
import { FileNode } from '../models/FileNode.js';
import { ExecutionSession } from '../models/ExecutionSession.js';
import { DEFAULT_TEMPLATES } from './templates.js';

// In-memory fallback stores
const memTemplates = new Map();
const memWorkspaces = new Map();
const memFiles = new Map(); // key: `${workspaceId}:${path}`
const memSessions = new Map();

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
 * Seeds default environment templates into MongoDB or the in-memory store.
 *
 * @returns {Promise<void>}
 */
export async function seedTemplates() {
  if (isMemoryMode()) {
    for (const tpl of DEFAULT_TEMPLATES) {
      if (!memTemplates.has(tpl.slug)) {
        memTemplates.set(tpl.slug, { ...tpl, _id: tpl.slug });
      }
    }
    return;
  }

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
  if (isMemoryMode()) {
    return Array.from(memTemplates.values());
  }
  return EnvironmentTemplate.find().lean();
}

/**
 * Retrieves a single template by slug.
 *
 * @param {string} slug
 * @returns {Promise<object|null>}
 */
export async function getTemplateBySlug(slug) {
  if (isMemoryMode()) {
    return memTemplates.get(slug) || null;
  }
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
  parts.pop(); // remove filename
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
  const sizeBytes = node.type === 'file' ? Buffer.byteLength(node.content || '', 'utf8') : 0;
  if (isMemoryMode()) {
    const key = `${workspaceId}:${node.path}`;
    const existing = memFiles.get(key);
    const record = {
      _id: existing?._id || crypto.randomUUID(),
      workspaceId,
      path: node.path,
      name: node.name,
      parentPath: node.parentPath,
      type: node.type,
      language: node.language || 'plaintext',
      content: node.content ?? '',
      sizeBytes,
      updatedAt: new Date().toISOString(),
    };
    memFiles.set(key, record);
    return record;
  }

  return FileNode.findOneAndUpdate(
    { workspaceId, path: node.path },
    {
      $set: {
        name: node.name,
        parentPath: node.parentPath,
        type: node.type,
        language: node.language || 'plaintext',
        content: node.content ?? '',
        sizeBytes,
      },
    },
    { upsert: true, new: true }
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
  ownerId = 'default-user',
}) {
  const template = await getTemplateBySlug(templateSlug);
  if (!template) {
    throw new Error(`Unknown template: ${templateSlug}`);
  }

  let workspace;
  if (isMemoryMode()) {
    const id = crypto.randomUUID();
    workspace = {
      _id: id,
      name: name.trim(),
      description,
      ownerId,
      templateSlug,
      status: 'idle',
      containerId: null,
      containerMode: 'local-sandbox',
      lastAccessedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    memWorkspaces.set(id, workspace);
  } else {
    const doc = await Workspace.create({
      name: name.trim(),
      description,
      ownerId,
      templateSlug,
    });
    workspace = doc.toObject();
  }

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

/**
 * Lists all workspaces, optionally filtered by ownerId.
 *
 * @param {string} [ownerId]
 * @returns {Promise<Array>}
 */
export async function listWorkspaces(ownerId) {
  if (isMemoryMode()) {
    const all = Array.from(memWorkspaces.values());
    return ownerId ? all.filter((w) => w.ownerId === ownerId) : all;
  }
  const query = ownerId ? { ownerId } : {};
  return Workspace.find(query).sort({ updatedAt: -1 }).lean();
}

/**
 * Retrieves a workspace by ID.
 *
 * @param {string} workspaceId
 * @returns {Promise<object|null>}
 */
export async function getWorkspace(workspaceId) {
  if (isMemoryMode()) {
    return memWorkspaces.get(workspaceId) || null;
  }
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
  if (isMemoryMode()) {
    const existing = memWorkspaces.get(workspaceId);
    if (!existing) return null;
    const updated = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    memWorkspaces.set(workspaceId, updated);
    return updated;
  }
  return Workspace.findByIdAndUpdate(workspaceId, { $set: patch }, { new: true }).lean();
}

/**
 * Deletes a workspace and all associated file nodes.
 *
 * @param {string} workspaceId
 * @returns {Promise<boolean>}
 */
export async function deleteWorkspace(workspaceId) {
  if (isMemoryMode()) {
    const existed = memWorkspaces.delete(workspaceId);
    for (const key of memFiles.keys()) {
      if (key.startsWith(`${workspaceId}:`)) {
        memFiles.delete(key);
      }
    }
    return existed;
  }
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
  let nodes;
  if (isMemoryMode()) {
    nodes = [];
    for (const [key, val] of memFiles.entries()) {
      if (key.startsWith(`${workspaceId}:`)) {
        nodes.push(val);
      }
    }
  } else {
    nodes = await FileNode.find({ workspaceId }).lean();
  }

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
export async function upsertWorkspaceFile(workspaceId, { path: rawPath, type = 'file', content = '', language }) {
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

  if (isMemoryMode()) {
    let count = 0;
    for (const [key, val] of memFiles.entries()) {
      if (key.startsWith(`${workspaceId}:`) && (val.path === norm || val.path.startsWith(prefix))) {
        memFiles.delete(key);
        count++;
      }
    }
    return count;
  }

  const res = await FileNode.deleteMany({
    workspaceId,
    $or: [{ path: norm }, { path: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } }],
  });
  return res.deletedCount || 0;
}

/**
 * Records an execution session log.
 *
 * @param {object} session
 * @returns {Promise<object>}
 */
export async function recordExecutionSession(session) {
  if (isMemoryMode()) {
    const id = crypto.randomUUID();
    const record = { _id: id, ...session };
    memSessions.set(id, record);
    return record;
  }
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
  if (isMemoryMode()) {
    return Array.from(memSessions.values())
      .filter((s) => s.workspaceId === workspaceId)
      .slice(-20)
      .reverse();
  }
  return ExecutionSession.find({ workspaceId }).sort({ startedAt: -1 }).limit(20).lean();
}
