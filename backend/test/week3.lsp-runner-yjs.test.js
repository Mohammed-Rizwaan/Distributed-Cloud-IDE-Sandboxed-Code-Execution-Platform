import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { MSG_SYNC, YjsRelay } from '../src/ws/yjsRelay.js';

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

  peerA.doc.transact(() => peerA.text.insert(0, 'Hello '), 'local');
  peerB.doc.transact(() => peerB.text.insert(peerB.text.length, 'Cloud IDE!'), 'local');

  assert.equal(peerA.text.toString(), peerB.text.toString());
  assert.ok(peerA.text.toString().includes('Hello'));
  assert.ok(peerA.text.toString().includes('Cloud IDE!'));

  peerA.ws.emit('close');
  peerB.ws.emit('close');
  assert.equal(relay.getStats().activeRooms, 0);
});
