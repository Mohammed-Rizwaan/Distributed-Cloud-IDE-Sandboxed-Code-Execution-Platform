import vm from 'node:vm';

/**
 * Completion catalogs and hover docs for built-in multi-language LSP fallback.
 * When external language server binaries (typescript-language-server, pylsp, clangd)
 * are available, the proxy can delegate to them; otherwise this engine serves
 * low-latency JSON-RPC 2.0 intelligence directly over WebSockets.
 */
const LANGUAGE_COMPLETIONS = {
  javascript: [
    { label: 'console.log', kind: 3, detail: '(...data: any[]) => void', insertText: 'console.log($1)' },
    { label: 'function', kind: 14, detail: 'Function declaration', insertText: 'function name(params) {\n  \n}' },
    { label: 'async', kind: 14, detail: 'Async function modifier', insertText: 'async ' },
    { label: 'await', kind: 14, detail: 'Await promise resolution', insertText: 'await ' },
    { label: 'import', kind: 14, detail: 'ES Module import', insertText: "import { } from '';" },
    { label: 'export', kind: 14, detail: 'ES Module export', insertText: 'export ' },
    { label: 'Promise.all', kind: 3, detail: 'Await iterable of promises', insertText: 'Promise.all([])' },
    { label: 'setTimeout', kind: 3, detail: 'Schedule delayed callback', insertText: 'setTimeout(() => {}, 1000)' },
    { label: 'JSON.stringify', kind: 3, detail: 'Serialize value to JSON', insertText: 'JSON.stringify(value, null, 2)' },
    { label: 'JSON.parse', kind: 3, detail: 'Parse JSON string', insertText: 'JSON.parse(text)' },
    { label: 'Array.from', kind: 3, detail: 'Create array from iterable', insertText: 'Array.from()' },
    { label: 'Map', kind: 7, detail: 'Key-value collection', insertText: 'new Map()' },
    { label: 'Set', kind: 7, detail: 'Unique value collection', insertText: 'new Set()' },
    { label: 'try', kind: 14, detail: 'Error handling block', insertText: 'try {\n  \n} catch (err) {\n  \n}' },
    { label: 'process.env', kind: 6, detail: 'Environment variables', insertText: 'process.env' },
  ],
  typescript: [
    { label: 'interface', kind: 8, detail: 'TypeScript interface', insertText: 'interface Name {\n  \n}' },
    { label: 'type', kind: 14, detail: 'Type alias', insertText: 'type Name = ' },
    { label: 'enum', kind: 13, detail: 'Enumeration', insertText: 'enum Name {\n  \n}' },
    { label: 'console.log', kind: 3, detail: '(...data: any[]) => void', insertText: 'console.log()' },
    { label: 'Promise', kind: 7, detail: 'Promise<T>', insertText: 'Promise<void>' },
    { label: 'Record', kind: 7, detail: 'Record<K, V>', insertText: 'Record<string, unknown>' },
  ],
  python: [
    { label: 'def', kind: 14, detail: 'Define function', insertText: 'def func_name():\n    pass' },
    { label: 'class', kind: 14, detail: 'Define class', insertText: 'class ClassName:\n    pass' },
    { label: 'print', kind: 3, detail: 'print(*values, sep=" ", end="\\n")', insertText: 'print()' },
    { label: 'range', kind: 3, detail: 'range(start, stop[, step])', insertText: 'range()' },
    { label: 'enumerate', kind: 3, detail: 'enumerate(iterable, start=0)', insertText: 'enumerate()' },
    { label: 'len', kind: 3, detail: 'len(obj) -> int', insertText: 'len()' },
    { label: 'import', kind: 14, detail: 'Import module', insertText: 'import ' },
    { label: 'from', kind: 14, detail: 'Import symbol from module', insertText: 'from module import symbol' },
    { label: 'lambda', kind: 14, detail: 'Anonymous function', insertText: 'lambda x: x' },
    { label: 'asyncio', kind: 9, detail: 'Asynchronous I/O stdlib module', insertText: 'asyncio' },
    { label: 'json.dumps', kind: 3, detail: 'Serialize object to JSON str', insertText: 'json.dumps()' },
    { label: 'if __name__ == "__main__":', kind: 15, detail: 'Entry point guard', insertText: 'if __name__ == "__main__":\n    main()' },
  ],
  cpp: [
    { label: '#include <iostream>', kind: 9, detail: 'Standard I/O streams', insertText: '#include <iostream>' },
    { label: '#include <vector>', kind: 9, detail: 'Dynamic array container', insertText: '#include <vector>' },
    { label: '#include <string>', kind: 9, detail: 'String library', insertText: '#include <string>' },
    { label: 'std::cout', kind: 6, detail: 'Standard output stream', insertText: 'std::cout <<  << std::endl;' },
    { label: 'std::vector', kind: 7, detail: 'std::vector<T>', insertText: 'std::vector<int>' },
    { label: 'std::unordered_map', kind: 7, detail: 'Hash map container', insertText: 'std::unordered_map<std::string, int>' },
    { label: 'int main()', kind: 15, detail: 'Program entry point', insertText: 'int main() {\n    return 0;\n}' },
  ],
  json: [
    { label: '"name"', kind: 10, detail: 'Package name field', insertText: '"name": ""' },
    { label: '"version"', kind: 10, detail: 'Semantic version', insertText: '"version": "1.0.0"' },
    { label: '"scripts"', kind: 10, detail: 'NPM scripts object', insertText: '"scripts": {}' },
    { label: '"dependencies"', kind: 10, detail: 'Runtime dependencies', insertText: '"dependencies": {}' },
  ],
  shell: [
    { label: 'echo', kind: 3, detail: 'Print line to stdout', insertText: 'echo ""' },
    { label: 'export', kind: 14, detail: 'Export environment variable', insertText: 'export VAR=value' },
    { label: 'set -euo pipefail', kind: 15, detail: 'Strict shell error mode', insertText: 'set -euo pipefail' },
    { label: 'grep', kind: 3, detail: 'Search text patterns', insertText: 'grep -rn "" .' },
  ],
};

const HOVER_DOCS = {
  console: 'Global console interface providing debugging stdout/stderr logging.',
  Promise: 'Represents the eventual completion or failure of an asynchronous operation.',
  async: 'Declares an asynchronous function that implicitly returns a Promise.',
  await: 'Pauses async function execution until a Promise settles.',
  def: 'Defines a Python function object.',
  print: 'Prints objects to the text stream file, separated by sep and followed by end.',
  vector: 'Sequence container representing an array that can change in size (C++ STL).',
  cout: 'Global C++ ostream object linked to standard output.',
  JSON: 'Built-in object providing parse() and stringify() for JSON data.',
};

/**
 * Computes line/character position diagnostics using language-specific syntax checks.
 *
 * @param {string} language
 * @param {string} text
 * @returns {Array<{ range: object, severity: number, source: string, message: string }>}
 */
export function computeDiagnostics(language, text) {
  const diagnostics = [];
  const lines = text.split('\n');

  const pushDiag = (line, col, endCol, severity, message) => {
    diagnostics.push({
      range: {
        start: { line: Math.max(0, line), character: Math.max(0, col) },
        end: { line: Math.max(0, line), character: Math.max(col + 1, endCol) },
      },
      severity, // 1 = Error, 2 = Warning, 3 = Information
      source: `cloudide-lsp(${language})`,
      message,
    });
  };

  // 1. JSON validation
  if (language === 'json') {
    try {
      JSON.parse(text);
    } catch (err) {
      const posMatch = /position (\d+)/i.exec(err.message);
      let line = 0;
      let col = 0;
      if (posMatch) {
        const offset = Number(posMatch[1]);
        const before = text.slice(0, offset).split('\n');
        line = before.length - 1;
        col = before[before.length - 1].length;
      }
      pushDiag(line, col, col + 1, 1, err.message);
    }
    return diagnostics;
  }

  // 2. JavaScript syntax validation via vm.Script (compile-only, never executes!)
  if (language === 'javascript') {
    const wrapped = text.replace(/^\s*(import|export)\s.*$/gm, ''); // allow ESM lines in check
    try {
      // eslint-disable-next-line no-new
      new vm.Script(wrapped, { filename: 'editor.js' });
    } catch (err) {
      const lineMatch = /editor\.js:(\d+)/.exec(err.stack || '');
      const line = lineMatch ? Number(lineMatch[1]) - 1 : 0;
      const lineText = lines[line] || '';
      pushDiag(line, 0, Math.max(1, lineText.length), 1, err.message);
    }

    // Lint hints
    lines.forEach((l, idx) => {
      if (/\beval\s*\(/.test(l)) {
        pushDiag(idx, l.indexOf('eval'), l.indexOf('eval') + 4, 2, 'Avoid eval() for security and performance.');
      }
      if (/\bvar\s+/.test(l)) {
        pushDiag(idx, l.indexOf('var'), l.indexOf('var') + 3, 3, 'Prefer const or let over var.');
      }
    });
    return diagnostics;
  }

  // 3. Balanced bracket/delimiter check for Python, C++, TypeScript, Shell
  const stack = [];
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const closers = { ')': '(', ']': '[', '}': '{' };

  lines.forEach((line, row) => {
    let inStr = null;
    for (let col = 0; col < line.length; col++) {
      const ch = line[col];
      if ((ch === '"' || ch === "'") && line[col - 1] !== '\\') {
        if (inStr === ch) inStr = null;
        else if (!inStr) inStr = ch;
        continue;
      }
      if (inStr) continue;
      if ((language === 'python' || language === 'shell') && ch === '#') break;
      if ((language === 'cpp' || language === 'typescript') && ch === '/' && line[col + 1] === '/') break;

      if (pairs[ch]) {
        stack.push({ ch, row, col });
      } else if (closers[ch]) {
        const top = stack.pop();
        if (!top || top.ch !== closers[ch]) {
          pushDiag(row, col, col + 1, 1, `Unmatched closing '${ch}'`);
        }
      }
    }

    // Python-specific lints
    if (language === 'python') {
      const trimmed = line.trim();
      if (/^(def|class|if|elif|else|for|while|try|except|finally)\b/.test(trimmed) && !trimmed.endsWith(':') && !trimmed.includes('#')) {
        pushDiag(row, 0, line.length, 1, "Expected ':' at end of block header");
      }
    }
    // C++-specific lints
    if (language === 'cpp' && /\bgets\s*\(/.test(line)) {
      pushDiag(row, line.indexOf('gets'), line.indexOf('gets') + 4, 1, 'gets() is unsafe and removed in C++14+; use std::getline.');
    }
  });

  for (const unclosed of stack) {
    pushDiag(unclosed.row, unclosed.col, unclosed.col + 1, 1, `Unclosed '${unclosed.ch}'`);
  }

  return diagnostics;
}

/**
 * Stateful per-connection JSON-RPC 2.0 LSP session handler.
 */
export class LspSession {
  /**
   * @param {{ language?: string, send: (msg: object) => void }} opts
   */
  constructor({ language = 'javascript', send }) {
    this.language = language;
    this.send = send;
    /** @type {Map<string, { text: string, language: string, version: number }>} */
    this.documents = new Map();
  }

  /**
   * Handles a single incoming JSON-RPC 2.0 message from the client.
   *
   * @param {object} msg
   */
  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params = {} } = msg;

    switch (method) {
      case 'initialize':
        this.send({
          jsonrpc: '2.0',
          id,
          result: {
            serverInfo: { name: 'cloudide-lsp-proxy', version: '1.0.0' },
            capabilities: {
              textDocumentSync: 1, // Full sync
              completionProvider: { triggerCharacters: ['.', ':', '<', '"'] },
              hoverProvider: true,
              diagnosticsProvider: true,
            },
          },
        });
        break;

      case 'initialized':
        break;

      case 'textDocument/didOpen': {
        const doc = params.textDocument || {};
        const lang = doc.languageId || this.language;
        this.documents.set(doc.uri, {
          text: doc.text || '',
          language: lang,
          version: doc.version || 1,
        });
        this._publishDiagnostics(doc.uri);
        break;
      }

      case 'textDocument/didChange': {
        const uri = params.textDocument?.uri;
        const existing = this.documents.get(uri) || { text: '', language: this.language, version: 0 };
        const change = params.contentChanges?.[0];
        if (change && typeof change.text === 'string') {
          existing.text = change.text;
          existing.version = params.textDocument?.version ?? existing.version + 1;
          this.documents.set(uri, existing);
          this._publishDiagnostics(uri);
        }
        break;
      }

      case 'textDocument/completion': {
        const uri = params.textDocument?.uri;
        const doc = this.documents.get(uri);
        const lang = doc?.language || this.language;
        const baseItems = [
          ...(LANGUAGE_COMPLETIONS[lang] || []),
          ...(lang === 'typescript' ? LANGUAGE_COMPLETIONS.javascript : []),
        ];

        // Extract identifiers present in the document as dynamic completions
        const symbolSet = new Set();
        if (doc?.text) {
          const matches = doc.text.match(/\b[a-zA-Z_][a-zA-Z0-9_]{2,}\b/g) || [];
          for (const m of matches) symbolSet.add(m);
        }
        const docItems = Array.from(symbolSet)
          .slice(0, 40)
          .map((sym) => ({ label: sym, kind: 6, detail: 'Local symbol', insertText: sym }));

        const items = [...baseItems, ...docItems];
        const seen = new Set();
        const unique = items.filter((item) => {
          if (seen.has(item.label)) return false;
          seen.add(item.label);
          return true;
        });

        this.send({
          jsonrpc: '2.0',
          id,
          result: { isIncomplete: false, items: unique },
        });
        break;
      }

      case 'textDocument/hover': {
        const uri = params.textDocument?.uri;
        const pos = params.position || { line: 0, character: 0 };
        const doc = this.documents.get(uri);
        let word = '';
        if (doc?.text) {
          const line = doc.text.split('\n')[pos.line] || '';
          const left = line.slice(0, pos.character).match(/[a-zA-Z_][a-zA-Z0-9_]*$/)?.[0] || '';
          const right = line.slice(pos.character).match(/^[a-zA-Z0-9_]*/)?.[0] || '';
          word = left + right;
        }
        const desc = HOVER_DOCS[word];
        this.send({
          jsonrpc: '2.0',
          id,
          result: desc
            ? { contents: { kind: 'markdown', value: `**\`${word}\`**\n\n${desc}` } }
            : null,
        });
        break;
      }

      case 'shutdown':
        this.send({ jsonrpc: '2.0', id, result: null });
        break;

      default:
        if (id !== undefined) {
          this.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
        }
    }
  }

  _publishDiagnostics(uri) {
    const doc = this.documents.get(uri);
    if (!doc) return;
    const diagnostics = computeDiagnostics(doc.language, doc.text);
    this.send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri, version: doc.version, diagnostics },
    });
  }
}
