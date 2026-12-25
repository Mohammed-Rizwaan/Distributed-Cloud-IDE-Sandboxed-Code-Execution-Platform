import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { getWsUrl } from './lspClient.js';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

const PEER_COLORS = ['#3b82f6', '#22c55e', '#f59e0b', '#ec4899', '#a855f7', '#06b6d4'];

/**
 * Real-time Yjs CRDT collaboration client synchronized over /ws/yjs.
 * Keeps a shared Y.Text ('content') synchronized across multiple browser editors
 * and broadcasts collaborator awareness (name, color, cursor presence).
 */
export class YjsCollabClient {
  constructor({ room, userName, initialContent = '', onRemoteChange, onPeersChange, onStatus }) {
    this.room = room;
    this.userName = userName || `Dev-${Math.floor(Math.random() * 900 + 100)}`;
    this.color = PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
    this.initialContent = initialContent;
    this.onRemoteChange = onRemoteChange;
    this.onPeersChange = onPeersChange;
    this.onStatus = onStatus;

    this.doc = new Y.Doc();
    this.yText = this.doc.getText('content');
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.ws = null;
    this._applyingRemote = false;
  }

  connect() {
    this.ws = new WebSocket(getWsUrl(`/ws/yjs?room=${encodeURIComponent(this.room)}`));
    this.ws.binaryType = 'arraybuffer';

    this.doc.on('update', (update, origin) => {
      if (origin === 'remote') return;
      if (this.ws?.readyState === WebSocket.OPEN) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        this.ws.send(encoding.toUint8Array(enc));
      }
    });

    this.yText.observe((_event, tx) => {
      if (tx.origin === 'remote') {
        this._applyingRemote = true;
        this.onRemoteChange?.(this.yText.toString());
        this._applyingRemote = false;
      }
    });

    this.awareness.on('update', ({ added, updated, removed }) => {
      const changed = added.concat(updated, removed);
      if (this.ws?.readyState === WebSocket.OPEN) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_AWARENESS);
        encoding.writeVarUint8Array(
          enc,
          awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
        );
        this.ws.send(encoding.toUint8Array(enc));
      }
      this._emitPeers();
    });

    this.ws.onopen = () => {
      this.onStatus?.('connected');
      this.awareness.setLocalStateField('user', {
        name: this.userName,
        color: this.color,
      });

      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, this.doc);
      this.ws.send(encoding.toUint8Array(enc));

      // Seed initial content if room doc arrives empty after short sync window
      setTimeout(() => {
        if (this.yText.length === 0 && this.initialContent) {
          this.doc.transact(() => {
            this.yText.insert(0, this.initialContent);
          }, 'local-seed');
        }
      }, 250);
    };

    this.ws.onmessage = (event) => {
      const bytes = new Uint8Array(event.data);
      const decoder = decoding.createDecoder(bytes);
      const encoder = encoding.createEncoder();
      const messageType = decoding.readVarUint(decoder);

      if (messageType === MSG_SYNC) {
        encoding.writeVarUint(encoder, MSG_SYNC);
        syncProtocol.readSyncMessage(decoder, encoder, this.doc, 'remote');
        if (encoding.length(encoder) > 1 && this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(encoding.toUint8Array(encoder));
        }
      } else if (messageType === MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(decoder);
        awarenessProtocol.applyAwarenessUpdate(this.awareness, update, 'remote');
        this._emitPeers();
      }
    };

    this.ws.onclose = () => {
      this.onStatus?.('disconnected');
    };

    this.ws.onerror = () => {
      this.onStatus?.('error');
    };
  }

  /**
   * Replaces the shared Y.Text buffer with minimal diff from local editor change.
   *
   * @param {string} nextValue
   */
  applyLocalChange(nextValue) {
    if (this._applyingRemote) return;
    const current = this.yText.toString();
    if (current === nextValue) return;

    // Common prefix/suffix diff keeps CRDT edits compact & cursor-friendly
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

    this.doc.transact(() => {
      if (endCurrent > start) {
        this.yText.delete(start, endCurrent - start);
      }
      if (endNext > start) {
        this.yText.insert(start, nextValue.slice(start, endNext));
      }
    }, 'local');
  }

  _emitPeers() {
    const peers = [];
    for (const [clientId, state] of this.awareness.getStates().entries()) {
      if (state?.user) {
        peers.push({ clientId, ...state.user });
      }
    }
    this.onPeersChange?.(peers);
  }

  destroy() {
    try {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'local');
    } catch {
      // Ignore cleanup error
    }
    this.ws?.close();
    this.doc.destroy();
  }
}
