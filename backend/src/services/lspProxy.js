import { containerManager } from './containerManager.js';

const MAX_CRASH_RESTARTS = 3;
const RESTART_DELAY_MS = 300;

/**
 * Encodes a JSON-RPC 2.0 object using standard LSP `Content-Length` framing.
 *
 * @param {object} message
 * @returns {Buffer}
 */
export function encodeLspMessage(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

/**
 * Incremental parser for LSP `Content-Length: <n>\r\n\r\n<json>` stdio streams.
 *
 * @param {(msg: object) => void} onMessage
 */
export function createLspMessageParser(onMessage) {
  let buffer = Buffer.alloc(0);

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);

      while (true) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;

        const headerText = buffer.subarray(0, headerEnd).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          throw new Error(`Invalid LSP header (missing Content-Length): ${headerText}`);
        }
        const contentLength = Number.parseInt(match[1], 10);
        const messageStart = headerEnd + 4;
        if (buffer.length < messageStart + contentLength) {
          return; // wait for complete body
        }

        const bodyBytes = buffer.subarray(messageStart, messageStart + contentLength);
        buffer = buffer.subarray(messageStart + contentLength);
        const parsed = JSON.parse(bodyBytes.toString('utf8'));
        onMessage(parsed);
      }
    },
  };
}

/**
 * Resolves the real language server command to run inside the LSP container.
 * No handwritten fallbacks or mocks.
 *
 * @param {string} language
 * @returns {string[]}
 */
export function resolveLspCommand(language) {
  if (language === 'javascript' || language === 'typescript') {
    return ['typescript-language-server', '--stdio'];
  }
  if (language === 'python') {
    return ['pyright-langserver', '--stdio'];
  }
  throw new Error(`No real language server available for language "${language}".`);
}

/**
 * Stateful WebSocket-to-container-stdio proxy for a real Language Server process.
 *
 * - Runs inside a dedicated hardened READ-ONLY Docker container (`cloudide.role=lsp`).
 * - Uses proper `Content-Length` JSON-RPC framing.
 * - Tracks `initialize` params and open documents so crash restarts automatically
 *   replay `initialize`, `initialized`, and `didOpen` for every open file.
 * - Cleans up the LSP process and container on disconnect or idle.
 */
export class LspSession {
  /**
   * @param {{ workspaceId: string, language: string, send: (msg: object) => void }} opts
   */
  constructor({ workspaceId, language, send }) {
    this.workspaceId = String(workspaceId);
    this.language = language;
    this.send = send;
    this.cmdArray = resolveLspCommand(language);

    this.lspContainer = null;
    this.stdio = null;
    this.disposed = false;
    this.restartCount = 0;
    this.restarting = false;
    this.ready = false;

    this.initializeParams = null;
    this.initializeRequestId = null;
    this.internalNextId = 900_000;
    this.replayPendingInitId = null;
    this.pendingBuffer = [];
    /** @type {Map<string, { languageId: string, version: number, text: string }>} */
    this.openDocuments = new Map();
  }

  async start() {
    if (this.disposed) return;
    this.lspContainer = await containerManager.acquireLspContainer(
      this.workspaceId,
      this.language
    );
    await this._spawnProcess(false);
  }

  async _spawnProcess(isRestart) {
    if (this.disposed || !this.lspContainer) return;

    const parser = createLspMessageParser((msg) => {
      if (this.disposed) return;
      this.lspContainer.lastUsedAt = new Date().toISOString();

      // Handle internal `initialize` response during crash-restart replay
      if (isRestart && this.replayPendingInitId !== null && msg.id === this.replayPendingInitId) {
        this.replayPendingInitId = null;
        this._writeRaw({ jsonrpc: '2.0', method: 'initialized', params: {} });
        for (const [uri, doc] of this.openDocuments.entries()) {
          this._writeRaw({
            jsonrpc: '2.0',
            method: 'textDocument/didOpen',
            params: {
              textDocument: {
                uri,
                languageId: doc.languageId,
                version: doc.version,
                text: doc.text,
              },
            },
          });
        }
        this.ready = true;
        this._flushPending();
        return;
      }

      this.send(msg);
    });

    this.stdio = await containerManager.openExecStdioStream(
      this.lspContainer.containerId,
      this.cmdArray,
      {
        onStdout: (chunk) => {
          try {
            parser.push(chunk);
          } catch (err) {
            console.error(`[lsp:${this.language}] Framing error:`, err.message);
          }
        },
        onStderr: (chunk) => {
          const text = chunk.toString('utf8').trim();
          if (text) {
            console.error(`[lsp:${this.language}] stderr:`, text);
          }
        },
        onClose: () => {
          if (!this.disposed) {
            this._handleUnexpectedExit();
          }
        },
        onError: (err) => {
          if (!this.disposed) {
            console.error(`[lsp:${this.language}] stream error:`, err.message);
          }
        },
      }
    );

    if (isRestart) {
      // Replay initialize + initialized + didOpen for all open documents
      const initId = this.internalNextId++;
      this.replayPendingInitId = initId;
      this._writeRaw({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: this.initializeParams || {
          processId: null,
          rootUri: 'file:///workspace',
          capabilities: {},
        },
      });
    } else {
      this.ready = true;
      this._flushPending();
    }
  }

  _handleUnexpectedExit() {
    if (this.disposed || this.restarting) return;
    if (this.restartCount >= MAX_CRASH_RESTARTS) {
      this.send({
        jsonrpc: '2.0',
        method: 'window/logMessage',
        params: {
          type: 1,
          message: `Language server (${this.language}) crashed ${MAX_CRASH_RESTARTS} times and stopped.`,
        },
      });
      return;
    }

    this.restarting = true;
    this.ready = false;
    this.restartCount += 1;
    setTimeout(async () => {
      try {
        if (!this.disposed) {
          await this._spawnProcess(true);
        }
      } catch (err) {
        console.error(`[lsp:${this.language}] Restart failed:`, err.message);
      } finally {
        this.restarting = false;
      }
    }, RESTART_DELAY_MS).unref?.();
  }

  _writeRaw(msg) {
    if (!this.stdio) return;
    this.stdio.write(encodeLspMessage(msg));
  }

  _flushPending() {
    while (this.pendingBuffer.length > 0 && this.ready && this.stdio) {
      const msg = this.pendingBuffer.shift();
      this._writeRaw(msg);
    }
  }

  handleMessage(msg) {
    if (this.disposed || !msg || typeof msg !== 'object') return;
    if (this.lspContainer) {
      this.lspContainer.lastUsedAt = new Date().toISOString();
    }

    // Track state needed for crash-restart replay
    if (msg.method === 'initialize') {
      const incomingParams = msg.params || {};
      this.initializeParams = {
        ...incomingParams,
        initializationOptions: {
          disableAutomaticTypingAcquisition: true,
          ...(incomingParams.initializationOptions || {}),
        },
      };
      this.initializeRequestId = msg.id;
      msg = { ...msg, params: this.initializeParams };
    } else if (msg.method === 'textDocument/didOpen') {
      const td = msg.params?.textDocument;
      if (td?.uri) {
        this.openDocuments.set(td.uri, {
          languageId: td.languageId || this.language,
          version: td.version ?? 1,
          text: td.text ?? '',
        });
      }
    } else if (msg.method === 'textDocument/didChange') {
      const uri = msg.params?.textDocument?.uri;
      const existing = uri ? this.openDocuments.get(uri) : null;
      const change = msg.params?.contentChanges?.[0];
      if (existing && change && typeof change.text === 'string') {
        existing.text = change.text;
        existing.version = msg.params?.textDocument?.version ?? existing.version + 1;
      }
    } else if (msg.method === 'textDocument/didClose') {
      const uri = msg.params?.textDocument?.uri;
      if (uri) this.openDocuments.delete(uri);
    }

    if (!this.ready || !this.stdio) {
      this.pendingBuffer.push(msg);
      return;
    }

    this._writeRaw(msg);
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    this.pendingBuffer = [];

    if (this.stdio) {
      try {
        this.stdio.destroy();
      } catch {
        // Ignore already-closed stream
      }
      this.stdio = null;
    }

    if (this.lspContainer) {
      const key = this.lspContainer.key;
      this.lspContainer = null;
      await containerManager.releaseLspContainer(key).catch(() => {});
    }
  }
}
