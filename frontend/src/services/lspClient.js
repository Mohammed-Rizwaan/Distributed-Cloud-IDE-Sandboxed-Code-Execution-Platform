/**
 * Builds the WebSocket URL for the given path, supporting both Vite dev proxy
 * and explicit VITE_WS_URL deployments (e.g., Nginx sticky WS routing).
 *
 * @param {string} wsPath
 * @returns {string}
 */
export function getWsUrl(wsPath) {
  const configured = import.meta.env.DEV ? '' : import.meta.env.VITE_WS_URL;
  if (configured) {
    return `${configured.replace(/\/$/, '')}${wsPath}`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${wsPath}`;
}

/**
 * WebSocket JSON-RPC 2.0 LSP client bridging Monaco Editor with the real
 * containerized language server via `/ws/lsp`.
 */
export class LspClient {
  constructor({ workspaceId, language, onDiagnostics, onStatus, onOpen }) {
    this.workspaceId = workspaceId;
    this.language = language;
    this.onDiagnostics = onDiagnostics;
    this.onStatus = onStatus;
    this.onOpen = onOpen;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.version = 1;
    this.connected = false;
  }

  connect() {
    this.disconnect();
    if (!this.workspaceId) return;
    if (this.language !== 'javascript' && this.language !== 'typescript' && this.language !== 'python') {
      this.onStatus?.('unsupported');
      return;
    }

    const url = getWsUrl(
      `/ws/lsp?workspaceId=${encodeURIComponent(this.workspaceId)}&language=${encodeURIComponent(this.language)}`
    );
    this.ws = new WebSocket(url);

    this.ws.onopen = () => {
      this.connected = true;
      this.onStatus?.('connecting');
      this.request('initialize', {
        processId: null,
        rootUri: 'file:///workspace',
        capabilities: {
          textDocument: {
            completion: { completionItem: { snippetSupport: false } },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            publishDiagnostics: {},
          },
        },
      })
        .then(() => {
          this.notify('initialized', {});
          this.onStatus?.('connected');
          this.onOpen?.();
        })
        .catch(() => {
          this.onStatus?.('error');
        });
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

  didClose(uri) {
    this.notify('textDocument/didClose', {
      textDocument: { uri },
    });
  }

  async complete(uri, line, character) {
    try {
      const res = await this.request('textDocument/completion', {
        textDocument: { uri },
        position: { line, character },
      });
      return Array.isArray(res) ? res : (res?.items || []);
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
