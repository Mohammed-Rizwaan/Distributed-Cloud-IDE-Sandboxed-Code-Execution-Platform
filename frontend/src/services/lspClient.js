/**
 * Builds the WebSocket URL for the given path, supporting both Vite dev proxy
 * and explicit VITE_WS_URL deployments (e.g., Nginx sticky WS routing).
 *
 * @param {string} wsPath
 * @returns {string}
 */
export function getWsUrl(wsPath) {
  const configured = import.meta.env.VITE_WS_URL;
  if (configured) {
    return `${configured.replace(/\/$/, '')}${wsPath}`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${wsPath}`;
}

/**
 * Lightweight WebSocket JSON-RPC 2.0 LSP client bridging Monaco Editor
 * with the backend /ws/lsp proxy for completions, hover, and live diagnostics.
 */
export class LspClient {
  constructor({ language, onDiagnostics, onStatus }) {
    this.language = language;
    this.onDiagnostics = onDiagnostics;
    this.onStatus = onStatus;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.version = 1;
    this.connected = false;
  }

  connect() {
    this.disconnect();
    const url = getWsUrl(`/ws/lsp?language=${encodeURIComponent(this.language)}`);
    this.ws = new WebSocket(url);

    this.ws.onopen = () => {
      this.connected = true;
      this.onStatus?.('connected');
      this.request('initialize', {
        processId: null,
        rootUri: 'file:///workspace',
        capabilities: {},
      })
        .then(() => {
          this.notify('initialized', {});
        })
        .catch(() => {});
    };

    this.ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'textDocument/publishDiagnostics') {
        this.onDiagnostics?.(msg.params?.uri, msg.params?.diagnostics || []);
      }
    };

    this.ws.onclose = () => {
      this.connected = false;
      this.onStatus?.('disconnected');
      for (const { reject } of this.pending.values()) {
        reject(new Error('LSP disconnected'));
      }
      this.pending.clear();
    };

    this.ws.onerror = () => {
      this.onStatus?.('error');
    };
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('LSP socket not open'));
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  notify(method, params) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  didOpen(uri, languageId, text) {
    this.version = 1;
    this.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: this.version, text },
    });
  }

  didChange(uri, text) {
    this.version += 1;
    this.notify('textDocument/didChange', {
      textDocument: { uri, version: this.version },
      contentChanges: [{ text }],
    });
  }

  async complete(uri, line, character) {
    try {
      const res = await this.request('textDocument/completion', {
        textDocument: { uri },
        position: { line, character },
      });
      return res?.items || [];
    } catch {
      return [];
    }
  }

  async hover(uri, line, character) {
    try {
      return await this.request('textDocument/hover', {
        textDocument: { uri },
        position: { line, character },
      });
    } catch {
      return null;
    }
  }

  disconnect() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
  }
}
