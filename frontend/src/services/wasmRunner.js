/**
 * Client-Side WebAssembly (WASM) & Offline Web Worker Execution Engine.
 *
 * Provides zero-latency offline code execution directly inside the browser:
 * 1. Compiles arithmetic expressions to real WebAssembly (.wasm) binary modules
 *    and executes them natively via `WebAssembly.instantiate`.
 * 2. Executes JavaScript offline inside an isolated Web Worker with console capture
 *    and hard timeout termination.
 */

function encodeSignedLEB128(value) {
  const bytes = [];
  let more = true;
  let val = value | 0;
  while (more) {
    let byte = val & 0x7f;
    val >>= 7;
    if ((val === 0 && (byte & 0x40) === 0) || (val === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    bytes.push(byte);
  }
  return bytes;
}

function encodeSection(id, payload) {
  return [id, payload.length, ...payload];
}

/**
 * Compiles a safe integer arithmetic expression (e.g. `(12 + 30) * 2`)
 * into a valid WebAssembly binary module exporting `eval() -> i32`.
 *
 * @param {string} expression
 * @returns {Uint8Array}
 */
export function compileExpressionToWasm(expression) {
  const tokens = expression.match(/\d+|[()+\-*/]/g);
  if (!tokens || tokens.join('') !== expression.replace(/\s+/g, '')) {
    throw new Error('Only integer literals and +, -, *, /, (, ) are supported by the inline WASM compiler.');
  }

  let pos = 0;
  const body = [];

  function parseExpr() {
    parseTerm();
    while (tokens[pos] === '+' || tokens[pos] === '-') {
      const op = tokens[pos++];
      parseTerm();
      body.push(op === '+' ? 0x6a : 0x6b); // i32.add / i32.sub
    }
  }

  function parseTerm() {
    parseFactor();
    while (tokens[pos] === '*' || tokens[pos] === '/') {
      const op = tokens[pos++];
      parseFactor();
      body.push(op === '*' ? 0x6c : 0x6d); // i32.mul / i32.div_s
    }
  }

  function parseFactor() {
    const tok = tokens[pos++];
    if (tok === '(') {
      parseExpr();
      if (tokens[pos++] !== ')') throw new Error('Unmatched parenthesis in expression');
    } else if (/^\d+$/.test(tok)) {
      body.push(0x41, ...encodeSignedLEB128(Number.parseInt(tok, 10))); // i32.const
    } else {
      throw new Error(`Unexpected token: ${tok}`);
    }
  }

  parseExpr();
  if (pos !== tokens.length) throw new Error(`Unexpected trailing token: ${tokens[pos]}`);
  body.push(0x0b); // end

  // WASM binary header
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // Type section: () -> i32
  const typeSection = encodeSection(0x01, [0x01, 0x60, 0x00, 0x01, 0x7f]);
  // Function section: func 0 uses type 0
  const funcSection = encodeSection(0x03, [0x01, 0x00]);
  // Export section: export "eval" -> func 0
  const name = Array.from('eval', (c) => c.charCodeAt(0));
  const exportSection = encodeSection(0x07, [0x01, name.length, ...name, 0x00, 0x00]);
  // Code section
  const funcBody = [0x00, ...body]; // 0 locals
  const codeSection = encodeSection(0x0a, [0x01, funcBody.length, ...funcBody]);

  return new Uint8Array([...header, ...typeSection, ...funcSection, ...exportSection, ...codeSection]);
}

/**
 * Runs an arithmetic expression directly in WebAssembly.
 *
 * @param {string} expression
 * @returns {Promise<{ value: number, bytecodeSize: number, compileMs: number, execMs: number }>}
 */
export async function executeWasmExpression(expression) {
  const c0 = performance.now();
  const bytes = compileExpressionToWasm(expression);
  const { instance } = await WebAssembly.instantiate(bytes);
  const compileMs = Number((performance.now() - c0).toFixed(3));

  const e0 = performance.now();
  const value = instance.exports.eval();
  const execMs = Number((performance.now() - e0).toFixed(3));

  return { value, bytecodeSize: bytes.byteLength, compileMs, execMs };
}

/**
 * Executes JavaScript offline inside an ephemeral Web Worker with hard timeout termination.
 * If the source is a single arithmetic expression, compiles and runs it via native WebAssembly!
 *
 * @param {{ language: string, code: string, timeoutMs?: number }} opts
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, totalMs: number, engine: string }>}
 */
export async function runOfflineFallback({ language, code, timeoutMs = 3000 }) {
  const start = performance.now();
  const trimmed = (code || '').trim();

  // Direct native WebAssembly fast path for arithmetic expressions
  if (/^[\d\s()+\-*/]+$/.test(trimmed) && trimmed.length > 0) {
    try {
      const wasmRes = await executeWasmExpression(trimmed);
      return {
        exitCode: 0,
        stdout: `[WASM] ${trimmed} = ${wasmRes.value}\n(${wasmRes.bytecodeSize} bytes compiled in ${wasmRes.compileMs}ms, executed in ${wasmRes.execMs}ms)`,
        stderr: '',
        totalMs: Number((performance.now() - start).toFixed(2)),
        engine: 'wasm-native-offline',
      };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `[WASM] ${err.message}`,
        totalMs: Number((performance.now() - start).toFixed(2)),
        engine: 'wasm-native-offline',
      };
    }
  }

  // Offline JavaScript execution in isolated Web Worker
  if (language === 'javascript' || language === 'js') {
    return new Promise((resolve) => {
      const workerCode = `
        const out = [];
        const err = [];
        const fmt = (a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })());
        const console = {
          log: (...args) => out.push(args.map(fmt).join(' ')),
          info: (...args) => out.push(args.map(fmt).join(' ')),
          warn: (...args) => err.push(args.map(fmt).join(' ')),
          error: (...args) => err.push(args.map(fmt).join(' ')),
        };
        self.onmessage = (e) => {
          try {
            const fn = new Function('console', e.data.code);
            const ret = fn(console);
            if (ret !== undefined && out.length === 0) out.push(fmt(ret));
            self.postMessage({ exitCode: 0, stdout: out.join('\\n'), stderr: err.join('\\n') });
          } catch (ex) {
            self.postMessage({ exitCode: 1, stdout: out.join('\\n'), stderr: String(ex && ex.message || ex) });
          }
        };
      `;

      const blob = new Blob([workerCode], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      const worker = new Worker(blobUrl);

      const timer = setTimeout(() => {
        worker.terminate();
        URL.revokeObjectURL(blobUrl);
        resolve({
          exitCode: 124,
          stdout: '',
          stderr: `Offline Worker timed out after ${timeoutMs}ms`,
          totalMs: Number((performance.now() - start).toFixed(2)),
          engine: 'web-worker-offline',
        });
      }, timeoutMs);

      worker.onmessage = (event) => {
        clearTimeout(timer);
        worker.terminate();
        URL.revokeObjectURL(blobUrl);
        resolve({
          ...event.data,
          totalMs: Number((performance.now() - start).toFixed(2)),
          engine: 'web-worker-offline',
        });
      };

      worker.postMessage({ code: trimmed });
    });
  }

  return {
    exitCode: 1,
    stdout: '',
    stderr: `Offline WASM fallback currently supports integer expressions and JavaScript. Connect to the backend sandbox to execute ${language}.`,
    totalMs: Number((performance.now() - start).toFixed(2)),
    engine: 'wasm-offline-unsupported',
  };
}
