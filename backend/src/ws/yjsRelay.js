import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { FileNode } from '../models/FileNode.js';
import { containerManager } from '../services/containerManager.js';
import { normalizeWorkspacePath } from '../services/workspaceStore.js';

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_CONTROL = 2;

const PERSIST_DEBOUNCE_MS = 500;

export function normalizeLF(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function makeRoomKey(workspaceId, filePath) {
  return `${String(workspaceId)}:${normalizeWorkspacePath(filePath)}`;
}

function applyMinimalDiff(yText, nextValue) {
  const current = yText.toString();
  if (current === nextValue) return;
  let start = 0;
  while (start < current.length && start < nextValue.length && current[start] === nextValue[start]) {
    start++;
  }
  let endCurrent = current.length;
  let endNext = nextValue.length;
  while (
    endCurrent > start &&
    endNext > start &&
    current[endCurrent - 1] === nextValue[endNext - 1]
  ) {
    endCurrent--;
    endNext--;
  }
  if (endCurrent > start) yText.delete(start, endCurrent - start);
  if (endNext > start) yText.insert(start, nextValue.slice(start, endNext));
}

/**
 * Shared CRDT room for a single workspace file, synchronized via standard Yjs binary protocol.
 * - Loads ONCE from MongoDB (never duplicates on reconnect/restart).
 * - Saves debounced `content` (LF) + `yjsState` to MongoDB and container volume.
 * - Cancels pending saves immediately on delete/rename so old files cannot reappear.
 */
class YjsRoom {
  constructor(key, workspaceId, filePath) {
    this.key = key;
    this.workspaceId = String(workspaceId);
    this.filePath = filePath;
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    /** @type {Set<import('ws').WebSocket>} */
    this.clients = new Set();
    /** @type {Map<import('ws').WebSocket, Set<number>>} */
    this.clientIds = new Map();

    this.loaded = false;
    this._loadPromise = null;
    this._saveTimer = null;
    this._dirty = false;
    this.retired = false;

    this.doc.on('update', (update, origin) => {
      if (this.retired) return;

      // Broadcast delta to all other connected clients
      if (origin !== 'db-load') {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.writeUpdate(encoder, update);
        const message = encoding.toUint8Array(encoder);
        for (const client of this.clients) {
          if (client !== origin && client.readyState === 1) {
            client.send(message);
          }
        }
      }

      // Schedule debounced save for real edits (not DB load or REST sync which already saves)
      if (origin !== 'db-load' && origin !== 'rest-sync') {
        this._dirty = true;
        this._scheduleSave();
      }
    });

    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      if (this.retired) return;
      const changed = added.concat(updated, removed);
      if (origin && this.clientIds.has(origin)) {
        const owned = this.clientIds.get(origin);
        for (const id of added) owned.add(id);
        for (const id of removed) owned.delete(id);
      }
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
      );
      const message = encoding.toUint8Array(encoder);
      for (const client of this.clients) {
        if (client !== origin && client.readyState === 1) {
          client.send(message);
        }
      }
    });
  }

  /**
   * Loads document state from MongoDB exactly once before syncing with clients.
   */
  async ensureLoaded() {
    if (this.loaded) return;
    if (this._loadPromise) return this._loadPromise;

    this._loadPromise = (async () => {
      const node = await FileNode.findOne({
        workspaceId: this.workspaceId,
        path: this.filePath,
      }).lean();

      if (node && !this.retired) {
        const yText = this.doc.getText('content');
        if (node.yjsState && node.yjsState.length > 0) {
          const stateBytes =
            node.yjsState instanceof Uint8Array
              ? node.yjsState
              : new Uint8Array(node.yjsState.buffer || node.yjsState);
          Y.applyUpdate(this.doc, stateBytes, 'db-load');
        } else if (node.content) {
          this.doc.transact(() => {
            yText.insert(0, normalizeLF(node.content));
          }, 'db-load');
        }
      }
      this.loaded = true;
    })();

    return this._loadPromise;
  }

  _scheduleSave() {
    if (this.retired) return;
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushSave().catch(() => {});
    }, PERSIST_DEBOUNCE_MS);
    this._saveTimer.unref?.();
  }

  cancelPendingSave() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
  }

  _broadcastControl(payload) {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_CONTROL);
    encoding.writeVarString(enc, JSON.stringify(payload));
    const frame = encoding.toUint8Array(enc);
    for (const client of this.clients) {
      if (client.readyState === 1) {
        client.send(frame);
      }
    }
  }

  /**
   * Persists current CRDT state (`yjsState`) + LF `content` to MongoDB and
   * syncs into the running container volume (respecting size limit & symlink checks).
   */
  async flushSave() {
    if (this.retired || !this._dirty) return;
    this._dirty = false;

    const text = normalizeLF(this.doc.getText('content').toString());
    const sizeBytes = Buffer.byteLength(text, 'utf8');
    const yjsState = Buffer.from(Y.encodeStateAsUpdate(this.doc));

    try {
      // Sync to container FIRST when running so size limit / symlink violations never poison MongoDB
      if (containerManager.getEnvironment(this.workspaceId)) {
        await containerManager.assertWorkspaceSizeWithinLimit(this.workspaceId, sizeBytes);
        await containerManager.writeNodeToContainer(this.workspaceId, {
          path: this.filePath,
          type: 'file',
          content: text,
        });
      }

      if (this.retired) return;

      const updated = await FileNode.findOneAndUpdate(
        { workspaceId: this.workspaceId, path: this.filePath },
        { $set: { content: text, yjsState, sizeBytes } },
        { returnDocument: 'after' }
      ).lean();

      if (!updated) {
        // File was deleted concurrently
        this._broadcastControl({ type: 'deleted', path: this.filePath });
        return;
      }

      this._broadcastControl({
        type: 'saved',
        path: this.filePath,
        savedAt: new Date().toISOString(),
      });
    } catch (err) {
      this._dirty = true;
      this._broadcastControl({
        type: 'save-error',
        path: this.filePath,
        error: err.message || 'Failed to save shared changes',
      });
    }
  }

  /**
   * Applies a REST write into this active Y.Doc so connected collaborators stay in sync
   * and returns the matching `yjsState` Buffer to persist in MongoDB.
   */
  applyExternalWrite(content) {
    this.cancelPendingSave();
    const norm = normalizeLF(content);
    this.doc.transact(() => {
      applyMinimalDiff(this.doc.getText('content'), norm);
    }, 'rest-sync');
    return Buffer.from(Y.encodeStateAsUpdate(this.doc));
  }

  addClient(ws) {
    this.clients.add(ws);
    this.clientIds.set(ws, new Set());

    const syncEnc = encoding.createEncoder();
    encoding.writeVarUint(syncEnc, MSG_SYNC);
    syncProtocol.writeSyncStep1(syncEnc, this.doc);
    ws.send(encoding.toUint8Array(syncEnc));

    const states = this.awareness.getStates();
    if (states.size > 0) {
      const awareEnc = encoding.createEncoder();
      encoding.writeVarUint(awareEnc, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        awareEnc,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, Array.from(states.keys()))
      );
      ws.send(encoding.toUint8Array(awareEnc));
    }
  }

  handleMessage(ws, rawMessage) {
    if (this.retired) return;
    const bytes = rawMessage instanceof Uint8Array ? rawMessage : new Uint8Array(rawMessage);
    const decoder = decoding.createDecoder(bytes);
    const encoder = encoding.createEncoder();
    const messageType = decoding.readVarUint(decoder);

    if (messageType === MSG_SYNC) {
      encoding.writeVarUint(encoder, MSG_SYNC);
      syncProtocol.readSyncMessage(decoder, encoder, this.doc, ws);
      if (encoding.length(encoder) > 1 && ws.readyState === 1) {
        ws.send(encoding.toUint8Array(encoder));
      }
    } else if (messageType === MSG_AWARENESS) {
      const update = decoding.readVarUint8Array(decoder);
      awarenessProtocol.applyAwarenessUpdate(this.awareness, update, ws);
    }
  }

  removeClient(ws) {
    this.clients.delete(ws);
    const owned = this.clientIds.get(ws);
    if (owned && owned.size > 0) {
      awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(owned), ws);
    }
    this.clientIds.delete(ws);
  }

  destroy() {
    this.retired = true;
    this.cancelPendingSave();
    this.awareness.destroy();
    this.doc.destroy();
  }
}

/**
 * Manages all active Yjs CRDT collaboration rooms across workspaces and files.
 */
export class YjsRelay {
  constructor() {
    /** @type {Map<string, YjsRoom>} */
    this.rooms = new Map();
  }

  getOrCreateRoom(roomName, workspaceId = null, filePath = null) {
    let room = this.rooms.get(roomName);
    if (!room) {
      const [wsPart, ...pathParts] = String(roomName).split(':');
      room = new YjsRoom(
        roomName,
        workspaceId || wsPart,
        filePath || pathParts.join(':') || '/'
      );
      this.rooms.set(roomName, room);
    }
    return room;
  }

  /**
   * Builds a consistent `yjsState` Buffer for a REST write (keeping active room in sync if open).
   */
  syncExternalWrite(workspaceId, filePath, content) {
    const norm = normalizeLF(content);
    const key = makeRoomKey(workspaceId, filePath);
    const activeRoom = this.rooms.get(key);
    if (activeRoom && !activeRoom.retired) {
      return activeRoom.applyExternalWrite(norm);
    }
    const tempDoc = new Y.Doc();
    if (norm) {
      tempDoc.getText('content').insert(0, norm);
    }
    const state = Buffer.from(Y.encodeStateAsUpdate(tempDoc));
    tempDoc.destroy();
    return state;
  }

  /**
   * Cancels pending saves, notifies clients, and retires rooms matching a deleted file/dir.
   */
  handleFileDeleted(workspaceId, rawPath) {
    const norm = normalizeWorkspacePath(rawPath);
    const prefix = `${norm}/`;
    for (const [key, room] of this.rooms.entries()) {
      if (room.workspaceId !== String(workspaceId)) continue;
      if (room.filePath === norm || room.filePath.startsWith(prefix)) {
        room.cancelPendingSave();
        room.retired = true;
        room._broadcastControl({ type: 'deleted', path: room.filePath });
        for (const ws of room.clients) {
          try { ws.close(1000, 'File deleted'); } catch {}
        }
        room.destroy();
        this.rooms.delete(key);
      }
    }
  }

  /**
   * Cancels pending saves, notifies clients, and retires rooms matching a renamed file/dir.
   */
  handleFileRenamed(workspaceId, oldRawPath, newRawPath) {
    const oldNorm = normalizeWorkspacePath(oldRawPath);
    const newNorm = normalizeWorkspacePath(newRawPath);
    const prefix = `${oldNorm}/`;
    for (const [key, room] of this.rooms.entries()) {
      if (room.workspaceId !== String(workspaceId)) continue;
      if (room.filePath === oldNorm || room.filePath.startsWith(prefix)) {
        const mappedPath =
          room.filePath === oldNorm
            ? newNorm
            : `${newNorm}${room.filePath.slice(oldNorm.length)}`;
        room.cancelPendingSave();
        room.retired = true;
        room._broadcastControl({
          type: 'renamed',
          oldPath: room.filePath,
          newPath: mappedPath,
        });
        for (const ws of room.clients) {
          try { ws.close(1000, 'File renamed'); } catch {}
        }
        room.destroy();
        this.rooms.delete(key);
      }
    }
  }

  /**
   * Attaches a WebSocket connection to a room (loads from MongoDB once before syncing).
   */
  async attachAsync(workspaceId, filePath, ws, preBufferedFrames = []) {
    const normPath = normalizeWorkspacePath(filePath);
    const key = makeRoomKey(workspaceId, normPath);
    const room = this.getOrCreateRoom(key, workspaceId, normPath);

    let ready = false;
    const earlyFrames = [...preBufferedFrames];

    ws.on('message', (data) => {
      if (!ready) {
        earlyFrames.push(data);
        return;
      }
      try {
        room.handleMessage(ws, data);
      } catch (err) {
        console.error(`[yjs] Error handling frame in room ${key}:`, err.message);
      }
    });

    ws.on('close', async () => {
      room.removeClient(ws);
      if (room.clients.size === 0 && !room.retired) {
        await room.flushSave().catch(() => {});
        room.destroy();
        this.rooms.delete(key);
      }
    });

    await room.ensureLoaded();
    if (room.retired || ws.readyState !== 1) return;

    room.addClient(ws);
    ready = true;
    while (earlyFrames.length > 0) {
      try {
        room.handleMessage(ws, earlyFrames.shift());
      } catch (err) {
        console.error(`[yjs] Error handling buffered frame in room ${key}:`, err.message);
      }
    }
  }

  /**
   * Synchronous attach helper preserved for unit tests.
   */
  attach(roomName, ws) {
    const room = this.getOrCreateRoom(roomName);
    room.loaded = true;
    room.addClient(ws);

    ws.on('message', (data) => {
      try {
        room.handleMessage(ws, data);
      } catch (err) {
        console.error(`[yjs] Error handling frame in room ${roomName}:`, err.message);
      }
    });

    ws.on('close', () => {
      room.removeClient(ws);
      if (room.clients.size === 0) {
        room.destroy();
        this.rooms.delete(roomName);
      }
    });
  }

  async flushAll() {
    await Promise.all(Array.from(this.rooms.values()).map((r) => r.flushSave().catch(() => {})));
  }

  getStats() {
    let totalClients = 0;
    for (const room of this.rooms.values()) totalClients += room.clients.size;
    return { activeRooms: this.rooms.size, totalClients };
  }
}

export const yjsRelay = new YjsRelay();
