import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as monaco from 'monaco-editor';
import { MonacoBinding } from 'y-monaco';
import { getWsUrl } from './lspClient.js';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_CONTROL = 2;

const PEER_COLORS = ['#3b82f6', '#22c55e', '#f59e0b', '#ec4899', '#a855f7', '#06b6d4'];

/**
 * Real-time Yjs CRDT collaboration client bound directly to Monaco via `y-monaco`.
 * - Server is the single source of truth (never seeds content client-side).
 * - Uses the bundled npm `monaco-editor` instance shared with `@monaco-editor/react`.
 * - Forces LF line endings so Windows CRLF never shifts cursor positions.
 * - Preserves local Y.Doc across disconnects so offline edits merge on reconnect.
 */
export class YjsCollabClient {
  constructor({
    workspaceId,
    filePath,
    editor,
    userName,
    onTextChange,
    onPeersChange,
    onStatus,
    onSaveState,
    onFileControl,
  }) {
    this.workspaceId = workspaceId;
    this.filePath = filePath;
    this.editor = editor;
    this.userName = userName || `Dev-${Math.floor(Math.random() * 900 + 100)}`;
    this.color = PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
    this.onTextChange = onTextChange;
    this.onPeersChange = onPeersChange;
    this.onStatus = onStatus;
    this.onSaveState = onSaveState;
    this.onFileControl = onFileControl;

    this.doc = new Y.Doc();
    this.yText = this.doc.getText('content');
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.ws = null;
    this.binding = null;
    this._destroyed = false;
    this._reconnectTimer = null;
    this._syncedOnce = false;
    this._observer = null;
    this._updateHandler = null;
    this._awarenessHandler = null;
  }

  connect() {
    if (this._destroyed || !this.workspaceId || !this.filePath) return;

    this._updateHandler = (update, origin) => {
      if (origin === 'remote') return;
      if (this.ws?.readyState === WebSocket.OPEN) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        this.ws.send(encoding.toUint8Array(enc));
      }
      if (origin !== 'remote' && this._syncedOnce) {
        this.onSaveState?.({ state: 'saving', error: null });
      }
    };
    this.doc.on('update', this._updateHandler);

    this._observer = (_event, tx) => {
      if (this._destroyed) return;
      const text = this.yText.toString();
      if (tx.origin === 'remote') {
        this.onTextChange?.(text, true);
      }
    };
    this.yText.observe(this._observer);

    this._awarenessHandler = ({ added, updated, removed }) => {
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
    };
    this.awareness.on('update', this._awarenessHandler);

    this._openSocket();
  }

  _bindMonacoIfReady() {
    if (this.binding || this._destroyed || !this.editor) return;
    const model = this.editor.getModel();
    if (!model) return;
    // Force LF line endings so Windows CRLF cannot shift cursor positions
    model.setEOL(monaco.editor.EndOfLineSequence.LF);
    this.binding = new MonacoBinding(
      this.yText,
      model,
      new Set([this.editor]),
      this.awareness
    );
  }

  _openSocket() {
    if (this._destroyed) return;
    const url = getWsUrl(
      `/ws/yjs?workspaceId=${encodeURIComponent(this.workspaceId)}&path=${encodeURIComponent(this.filePath)}`
    );
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this._destroyed) {
        ws.close();
        return;
      }
      this.onStatus?.('connected');
      this.awareness.setLocalStateField('user', {
        name: this.userName,
        color: this.color,
      });

      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, this.doc);
      ws.send(encoding.toUint8Array(enc));
    };

    ws.onmessage = (event) => {
      if (this._destroyed) return;
      const bytes = new Uint8Array(event.data);
      const decoder = decoding.createDecoder(bytes);
      const encoder = encoding.createEncoder();
      const messageType = decoding.readVarUint(decoder);

      if (messageType === MSG_SYNC) {
        encoding.writeVarUint(encoder, MSG_SYNC);
        const syncType = syncProtocol.readSyncMessage(decoder, encoder, this.doc, 'remote');
        if (encoding.length(encoder) > 1 && ws.readyState === WebSocket.OPEN) {
          ws.send(encoding.toUint8Array(encoder));
        }
        // Bind Monaco only after receiving initial SyncStep2 from server (no blank flash / no duplication)
        if (!this._syncedOnce && (syncType === syncProtocol.messageYjsSyncStep2 || syncType === syncProtocol.messageYjsUpdate)) {
          this._syncedOnce = true;
          this._bindMonacoIfReady();
          this.onTextChange?.(this.yText.toString(), true);
        }
      } else if (messageType === MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(decoder);
        awarenessProtocol.applyAwarenessUpdate(this.awareness, update, 'remote');
        this._emitPeers();
      } else if (messageType === MSG_CONTROL) {
        try {
          const payload = JSON.parse(decoding.readVarString(decoder));
          if (payload.type === 'saved') {
            this.onSaveState?.({ state: 'saved', error: null, savedAt: payload.savedAt });
          } else if (payload.type === 'save-error') {
            this.onSaveState?.({ state: 'error', error: payload.error });
          } else if (payload.type === 'deleted' || payload.type === 'renamed') {
            this.onFileControl?.(payload);
          }
        } catch {
          // Ignore malformed control payload
        }
      }
    };

    ws.onclose = (ev) => {
      if (this._destroyed) return;
      this.onStatus?.('disconnected');
      // Do not auto-reconnect if server explicitly closed due to invalid/deleted/renamed file
      if (ev.code === 1000 || ev.code === 1008) return;
      this._reconnectTimer = setTimeout(() => this._openSocket(), 1500);
    };

    ws.onerror = () => {
      if (!this._destroyed) {
        this.onStatus?.('error');
      }
    };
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

  /**
   * Cleanly destroys the MonacoBinding and WebSocket, returning the latest text
   * so switching files never loses unsaved edits.
   */
  destroy() {
    const latestText = this.yText.toString();
    this._destroyed = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.binding) {
      try {
        this.binding.destroy();
      } catch {
        // Ignore already-disposed model
      }
      this.binding = null;
    }
    if (this._observer) this.yText.unobserve(this._observer);
    if (this._updateHandler) this.doc.off('update', this._updateHandler);
    if (this._awarenessHandler) this.awareness.off('update', this._awarenessHandler);
    try {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'local');
    } catch {
      // Ignore cleanup error
    }
    this.ws?.close(1000, 'Client closed');
    this.doc.destroy();
    return latestText;
  }
}
