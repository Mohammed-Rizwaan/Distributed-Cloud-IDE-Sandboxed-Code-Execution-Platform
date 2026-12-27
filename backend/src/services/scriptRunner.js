import vm from 'node:vm';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { buildSanitizedEnv, inspectCommandSafety } from './sandboxPolicy.js';

/**
 * Internal Sub-Second Script Compilation & Execution Micro-Service.
 *
 * - JavaScript executes inside a warm isolated `node:vm` context with
 *   microsecond-level startup, hard timeout enforcement, and incremental log callbacks.
 * - Python, C++, and Shell execute in a temporary isolated directory with
 *   incremental stdout/stderr streaming and sanitized environment variables.
 */
export class ScriptRunnerService {
  constructor() {
    this.defaultTimeoutMs = 5000;
    this.maxOutputBytes = 64 * 1024;
  }

  /**
   * Executes a short script with incremental log streaming.
   *
   * @param {{ language: string, code: string, timeoutMs?: number, onChunk?: (event: { stream: string, data: string }) => void }} opts
   * @returns {Promise<{ language: string, exitCode: number, stdout: string, stderr: string, compileMs: number, execMs: number, totalMs: number, timedOut: boolean, engine: string }>}
   */
  async run({ language = 'javascript', code = '', timeoutMs, onChunk }) {
    const limitMs = Math.min(Math.max(timeoutMs || this.defaultTimeoutMs, 100), 15000);
    const totalStart = performance.now();

    if (typeof code !== 'string') {
      throw new Error('Script code must be a string');
    }

    const safety = inspectCommandSafety(code);
    if (!safety.safe) {
      const msg = `Blocked by sandbox security policy: ${safety.violations.join(', ')}`;
      onChunk?.({ stream: 'stderr', data: msg + '\n' });
      const elapsed = Number((performance.now() - totalStart).toFixed(2));
      return {
        language,
        exitCode: 126,
        stdout: '',
        stderr: msg,
        compileMs: 0,
        execMs: 0,
        totalMs: elapsed,
        timedOut: false,
        engine: 'policy-guard',
      };
    }

    if (language === 'javascript' || language === 'js') {
      return this._runJavaScriptVm(code, limitMs, onChunk, totalStart);
    }

    return this._runExternalRuntime(language, code, limitMs, onChunk, totalStart);
  }

  async _runJavaScriptVm(code, timeoutMs, onChunk, totalStart) {
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    let timedOut = false;

    const append = (stream, text) => {
      const chunk = `${text}\n`;
      if (stream === 'stdout') {
        if (stdout.length < this.maxOutputBytes) {
          const slice = chunk.slice(0, this.maxOutputBytes - stdout.length);
          stdout += slice;
          onChunk?.({ stream: 'stdout', data: slice });
        }
      } else {
        if (stderr.length < this.maxOutputBytes) {
          const slice = chunk.slice(0, this.maxOutputBytes - stderr.length);
          stderr += slice;
          onChunk?.({ stream: 'stderr', data: slice });
        }
      }
    };

    const formatArg = (a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    };

    const sandboxConsole = {
      log: (...args) => append('stdout', args.map(formatArg).join(' ')),
      info: (...args) => append('stdout', args.map(formatArg).join(' ')),
      warn: (...args) => append('stderr', args.map(formatArg).join(' ')),
      error: (...args) => append('stderr', args.map(formatArg).join(' ')),
    };

    // Strict VM context: no process, require, fs, child_process, net, fetch
    const context = vm.createContext(
      {
        console: sandboxConsole,
        Math,
        Date,
        JSON,
        Array,
        Object,
        String,
        Number,
        Boolean,
        Map,
        Set,
        RegExp,
        Error,
        parseInt,
        parseFloat,
        isNaN,
        isFinite,
      },
      {
        codeGeneration: { strings: false, wasm: false },
      }
    );

    const compileStart = performance.now();
    let script;
    try {
      script = new vm.Script(code, { filename: 'snippet.js' });
    } catch (err) {
      const compileMs = Number((performance.now() - compileStart).toFixed(2));
      append('stderr', err.stack || err.message);
      return {
        language: 'javascript',
        exitCode: 1,
        stdout,
        stderr,
        compileMs,
        execMs: 0,
        totalMs: Number((performance.now() - totalStart).toFixed(2)),
        timedOut: false,
        engine: 'vm-warm',
      };
    }
    const compileMs = Number((performance.now() - compileStart).toFixed(2));

    const execStart = performance.now();
    try {
      const returnValue = script.runInContext(context, {
        timeout: timeoutMs,
        breakOnSigint: true,
      });
      if (returnValue !== undefined && stdout === '') {
        append('stdout', formatArg(returnValue));
      }
    } catch (err) {
      exitCode = 1;
      if (/Script execution timed out/i.test(err.message)) {
        timedOut = true;
        exitCode = 124;
      }
      append('stderr', err.message);
    }

    const execMs = Number((performance.now() - execStart).toFixed(2));
    return {
      language: 'javascript',
      exitCode,
      stdout,
      stderr,
      compileMs,
      execMs,
      totalMs: Number((performance.now() - totalStart).toFixed(2)),
      timedOut,
      engine: 'vm-warm',
    };
  }

  async _runExternalRuntime(language, code, timeoutMs, onChunk, totalStart) {
    const tmpDir = path.join(os.tmpdir(), `cloudide-run-${crypto.randomUUID().slice(0, 10)}`);
    await fs.mkdir(tmpDir, { recursive: true });

    let command;
    let compileMs = 0;
    try {
      if (language === 'python' || language === 'py') {
        await fs.writeFile(path.join(tmpDir, 'main.py'), code, 'utf8');
        command = process.platform === 'win32' ? 'python main.py' : 'python3 main.py';
      } else if (language === 'shell' || language === 'bash' || language === 'sh') {
        await fs.writeFile(path.join(tmpDir, 'script.sh'), code, 'utf8');
        command = 'sh script.sh';
      } else if (language === 'cpp' || language === 'c++') {
        const srcFile = path.join(tmpDir, 'main.cpp');
        await fs.writeFile(srcFile, code, 'utf8');
        const cStart = performance.now();
        const outBin = process.platform === 'win32' ? 'main.exe' : './main';
        const comp = await this._spawnStream(`g++ -std=c++17 -O2 main.cpp -o ${outBin}`, tmpDir, timeoutMs, onChunk);
        compileMs = Number((performance.now() - cStart).toFixed(2));
        if (comp.exitCode !== 0) {
          return {
            language,
            exitCode: comp.exitCode,
            stdout: comp.stdout,
            stderr: comp.stderr,
            compileMs,
            execMs: 0,
            totalMs: Number((performance.now() - totalStart).toFixed(2)),
            timedOut: comp.timedOut,
            engine: 'gcc-subprocess',
          };
        }
        command = outBin;
      } else {
        throw new Error(`Unsupported runner language: ${language}`);
      }

      const execStart = performance.now();
      const res = await this._spawnStream(command, tmpDir, timeoutMs, onChunk);
      const execMs = Number((performance.now() - execStart).toFixed(2));

      return {
        language,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        compileMs,
        execMs,
        totalMs: Number((performance.now() - totalStart).toFixed(2)),
        timedOut: res.timedOut,
        engine: `${language}-subprocess`,
      };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  _spawnStream(command, cwd, timeoutMs, onChunk) {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const child = spawn(command, {
        cwd,
        shell: true,
        env: buildSanitizedEnv(cwd),
        windowsHide: true,
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (stdout.length < this.maxOutputBytes) {
          const slice = text.slice(0, this.maxOutputBytes - stdout.length);
          stdout += slice;
          onChunk?.({ stream: 'stdout', data: slice });
        }
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (stderr.length < this.maxOutputBytes) {
          const slice = text.slice(0, this.maxOutputBytes - stderr.length);
          stderr += slice;
          onChunk?.({ stream: 'stderr', data: slice });
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        const msg = err.message;
        stderr += msg;
        onChunk?.({ stream: 'stderr', data: msg });
        resolve({ exitCode: 1, stdout, stderr, timedOut });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: timedOut ? 124 : (code ?? 0),
          stdout,
          stderr,
          timedOut,
        });
      });
    });
  }
}

export const scriptRunner = new ScriptRunnerService();
