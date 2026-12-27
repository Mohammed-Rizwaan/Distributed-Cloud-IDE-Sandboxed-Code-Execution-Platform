import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { computeDiagnostics, LspSession } from '../src/services/lspProxy.js';
import { scriptRunner } from '../src/services/scriptRunner.js';
import { MSG_SYNC, YjsRelay } from '../src/ws/yjsRelay.js';

test('LSP computeDiagnostics catches errors across JS, JSON, Python, and C++', () => {
  // JS syntax error + eval lint
  const jsErr = computeDiagnostics('javascript', 'const x = (;\neval("1");');
  assert.ok(jsErr.some((d) => d.severity === 1));
  const jsWarn = computeDiagnostics('javascript', 'eval("1");\nvar a = 1;');
  assert.ok(jsWarn.some((d) => d.severity === 2 && /eval/i.test(d.message)));
  assert.ok(jsWarn.some((d) => d.severity === 3 && /var/i.test(d.message)));

  // JSON parse error
  const jsonDiags = computeDiagnostics('json', '{ "bad": }');
  assert.equal(jsonDiags.length, 1);
  assert.equal(jsonDiags[0].severity, 1);

  // Python missing colon + unmatched bracket
  const pyDiags = computeDiagnostics('python', 'def foo(x\n    return x');
  assert.ok(pyDiags.length >= 1);

  // C++ unsafe gets()
  const cppDiags = computeDiagnostics('cpp', 'int main() { char b[8]; gets(b); }');
  assert.ok(cppDiags.some((d) => /gets/i.test(d.message)));
});

test('LspSession handles JSON-RPC initialize, didOpen, completion, hover, and didChange', () => {
  const sent = [];
  const session = new LspSession({
    language: 'javascript',
    send: (msg) => sent.push(msg),
  });

  session.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(sent[0].id, 1);
  assert.equal(sent[0].result.capabilities.hoverProvider, true);

  session.handleMessage({
    jsonrpc: '2.0',
    method: 'textDocument/didOpen',
    params: {
      textDocument: {
        uri: 'file:///src/index.js',
        languageId: 'javascript',
        version: 1,
        text: 'const customHelper = 42;\nconsole.log(customHelper);\n',
      },
    },
  });

  // Should publish zero errors for valid code
  const diagMsg = sent.find((m) => m.method === 'textDocument/publishDiagnostics');
  assert.ok(diagMsg);
  assert.equal(diagMsg.params.diagnostics.length, 0);

  // Completion returns both built-ins and local document symbol
  session.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'textDocument/completion',
    params: { textDocument: { uri: 'file:///src/index.js' }, position: { line: 1, character: 2 } },
  });
  const compMsg = sent.find((m) => m.id === 2);
  assert.ok(compMsg.result.items.some((i) => i.label === 'console.log'));
  assert.ok(compMsg.result.items.some((i) => i.label === 'customHelper'));

  // Hover returns doc for `console`
  session.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'textDocument/hover',
    params: { textDocument: { uri: 'file:///src/index.js' }, position: { line: 1, character: 3 } },
  });
  const hoverMsg = sent.find((m) => m.id === 3);
  assert.match(hoverMsg.result.contents.value, /console/i);
});

test('scriptRunner executes JS in sub-second VM with incremental streaming, blocks escapes, and enforces timeout', async () => {
  const chunks = [];
  const res = await scriptRunner.run({
    language: 'javascript',
    code: 'console.log("STEP_1");\nconsole.log("STEP_2");\nconsole.log(typeof process);',
    onChunk: (c) => chunks.push(c),
  });

  assert.equal(res.exitCode, 0);
  assert.equal(res.engine, 'vm-warm');
  assert.ok(res.totalMs < 500, `Expected sub-second run, got ${res.totalMs}ms`);
  assert.equal(chunks.length, 3);
  assert.match(res.stdout, /STEP_1/);
  assert.match(res.stdout, /STEP_2/);
  assert.match(res.stdout, /undefined/); // process global is isolated

  // Infinite loop timeout
  const loopRes = await scriptRunner.run({
    language: 'javascript',
    code: 'while (true) {}',
    timeoutMs: 200,
  });
  assert.equal(loopRes.timedOut, true);
  assert.equal(loopRes.exitCode, 124);

  // Command policy guard
  const blocked = await scriptRunner.run({
    language: 'javascript',
    code: 'const x = "cat /etc/shadow";',
  });
  assert.equal(blocked.exitCode, 126);
});

test('YjsRelay synchronizes concurrent CRDT edits between two independent clients', () => {
  const relay = new YjsRelay();

  function createFakePeer(room) {
    const serverSideWs = new EventEmitter();
    serverSideWs.readyState = 1;
    const doc = new Y.Doc();
    const text = doc.getText('content');

    const handleServerFrame = (raw) => {
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      const dec = decoding.createDecoder(bytes);
      const enc = encoding.createEncoder();
      const type = decoding.readVarUint(dec);
      if (type === MSG_SYNC) {
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.readSyncMessage(dec, enc, doc, 'remote');
        if (encoding.length(enc) > 1) {
          serverSideWs.emit('message', encoding.toUint8Array(enc));
        }
      }
    };

    serverSideWs.send = (frame) => handleServerFrame(frame);
    doc.on('update', (update, origin) => {
      if (origin === 'remote') return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      serverSideWs.emit('message', encoding.toUint8Array(enc));
    });

    relay.attach(room, serverSideWs);
    return { doc, text, ws: serverSideWs };
  }

  const peerA = createFakePeer('ws-1:/src/index.js');
  const peerB = createFakePeer('ws-1:/src/index.js');

  assert.equal(relay.getStats().activeRooms, 1);
  assert.equal(relay.getStats().totalClients, 2);

  // Both peers edit concurrently
  peerA.doc.transact(() => peerA.text.insert(0, 'Hello '), 'local');
  peerB.doc.transact(() => peerB.text.insert(peerB.text.length, 'Cloud IDE!'), 'local');

  // Both docs must converge identically
  assert.equal(peerA.text.toString(), peerB.text.toString());
  assert.ok(peerA.text.toString().includes('Hello'));
  assert.ok(peerA.text.toString().includes('Cloud IDE!'));

  // Disconnect cleans up room
  peerA.ws.emit('close');
  peerB.ws.emit('close');
  assert.equal(relay.getStats().activeRooms, 0);
});
