import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;

/**
 * Represents a shared CRDT document room synchronized via Yjs binary protocol.
 */
class YjsRoom {
  constructor(name) {
    this.name = name;
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    /** @type {Set<import('ws').WebSocket>} */
    this.clients = new Set();
    /** @type {Map<import('ws').WebSocket, Set<number>>} */
    this.clientIds = new Map();

    this.doc.on('update', (update, origin) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      const message = encoding.toUint8Array(encoder);
      for (const client of this.clients) {
        if (client !== origin && client.readyState === 1) {
          client.send(message);
        }
      }
    });

    this.awareness.on('update', ({ added, updated, removed }, origin) => {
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
   * Registers a WebSocket client into the room and sends initial sync step 1 + awareness.
   *
   * @param {import('ws').WebSocket} ws
   */
  addClient(ws) {
    this.clients.add(ws);
    this.clientIds.set(ws, new Set());

    // Send SyncStep1 so client reconciles state vector immediately
    const syncEnc = encoding.createEncoder();
    encoding.writeVarUint(syncEnc, MSG_SYNC);
    syncProtocol.writeSyncStep1(syncEnc, this.doc);
    ws.send(encoding.toUint8Array(syncEnc));

    // Send existing awareness states if any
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

  /**
   * Processes an incoming binary Yjs protocol frame from a client.
   *
   * @param {import('ws').WebSocket} ws
   * @param {Uint8Array} rawMessage
   */
  handleMessage(ws, rawMessage) {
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

  /**
   * Removes a disconnected client and broadcasts its awareness removal.
   *
   * @param {import('ws').WebSocket} ws
   */
  removeClient(ws) {
    this.clients.delete(ws);
    const owned = this.clientIds.get(ws);
    if (owned && owned.size > 0) {
      awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(owned), ws);
    }
    this.clientIds.delete(ws);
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

  /**
   * Gets or creates a CRDT room.
   *
   * @param {string} roomName
   * @returns {YjsRoom}
   */
  getOrCreateRoom(roomName) {
    let room = this.rooms.get(roomName);
    if (!room) {
      room = new YjsRoom(roomName);
      this.rooms.set(roomName, room);
    }
    return room;
  }

  /**
   * Attaches a WebSocket connection to the specified room.
   *
   * @param {string} roomName
   * @param {import('ws').WebSocket} ws
   */
  attach(roomName, ws) {
    const room = this.getOrCreateRoom(roomName);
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
      // Clean up awareness interval and Y.Doc when room becomes empty
      if (room.clients.size === 0) {
        room.awareness.destroy();
        room.doc.destroy();
        this.rooms.delete(roomName);
      }
    });
  }

  getStats() {
    let totalClients = 0;
    for (const room of this.rooms.values()) totalClients += room.clients.size;
    return { activeRooms: this.rooms.size, totalClients };
  }
}

export const yjsRelay = new YjsRelay();
