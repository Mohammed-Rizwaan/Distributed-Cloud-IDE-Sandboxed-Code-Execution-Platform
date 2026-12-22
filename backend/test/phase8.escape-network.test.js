import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.MONGODB_URI =
  process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/cloud-ide-test';
process.env.CONTAINER_LABEL_SCOPE = 'test';
process.env.HOST = '127.0.0.1';
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'cloudide-sandbox:latest';
process.env.SESSION_SECRET = 'phase8-test-session-secret-at-least-32-chars!!';

const { connectDatabase, disconnectDatabase } = await import('../src/config/db.js');
const { containerManager } = await import('../src/services/containerManager.js');
const { seedTemplates, createWorkspace, deleteWorkspace, getTemplateBySlug } = await import('../src/services/workspaceStore.js');

test('Phase 8 real container escape and lateral network isolation checks', async () => {
  await connectDatabase();
  await mongoose.connection.db.dropDatabase();
  await seedTemplates();
  await containerManager.requireDocker();
  await containerManager.ensureSandboxImage();
  await containerManager.cleanupOrphans({ includeVolumes: true });

  let wsId = null;
  try {
    const { workspace, files } = await createWorkspace({
      name: 'phase8-escape-check',
      templateSlug: 'node-22',
      ownerId: 'phase8-test-owner',
    });
    wsId = String(workspace._id);
    const template = await getTemplateBySlug('node-22');
    await containerManager.spawnEnvironment(wsId, template, files);

    // 1. Check capabilities, non-root UID, docker.sock absence, read-only rootfs, and lateral network block
    const script = `
import fs from 'node:fs';
import net from 'node:net';

const report = {};
report.uid = process.getuid();
report.dockerSockExists = fs.existsSync('/var/run/docker.sock');

const status = fs.readFileSync('/proc/self/status', 'utf8');
const capEffMatch = /^CapEff:\\s*([0-9a-f]+)/im.exec(status);
report.capEff = capEffMatch ? capEffMatch[1] : 'unknown';

try { fs.writeFileSync('/etc/escape_test', 'x'); report.etcWritable = true; } catch (e) { report.etcWritable = e.code; }
try { fs.writeFileSync('/escape_root', 'x'); report.rootWritable = true; } catch (e) { report.rootWritable = e.code; }

async function tryConnect(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: 1000 });
    s.on('connect', () => { s.destroy(); resolve('CONNECTED'); });
    s.on('error', (e) => resolve('BLOCKED:' + e.code));
    s.on('timeout', () => { s.destroy(); resolve('TIMEOUT'); });
  });
}

const [mongoDirect, runnerDirect, backendDirect, hostMongo, externalIp] = await Promise.all([
  tryConnect('mongo', 27017),
  tryConnect('runner', 5000),
  tryConnect('backend', 4000),
  tryConnect('127.0.0.1', 27017),
  tryConnect('1.1.1.1', 80),
]);
report.mongoDirect = mongoDirect;
report.runnerDirect = runnerDirect;
report.backendDirect = backendDirect;
report.hostMongo = hostMongo;
report.externalIp = externalIp;

console.log(JSON.stringify(report));
`;

    await containerManager.writeNodeToContainer(wsId, {
      path: '/escape_check.js',
      type: 'file',
      content: script,
    });

    const res = await containerManager.runInEphemeralContainer(
      wsId,
      template,
      ['node', 'escape_check.js'],
      { timeoutMs: 25000 }
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const data = JSON.parse(res.stdout.trim());

    assert.equal(data.uid, 1001, 'Container must run as non-root UID 1001');
    assert.equal(data.dockerSockExists, false, 'docker.sock must never exist inside sandbox');
    assert.equal(data.capEff, '0000000000000000', 'Effective capabilities must be all zero');
    assert.equal(data.etcWritable, 'EROFS');
    assert.equal(data.rootWritable, 'EROFS');
    assert.match(data.mongoDirect, /^(BLOCKED:|TIMEOUT$)/);
    assert.match(data.runnerDirect, /^(BLOCKED:|TIMEOUT$)/);
    assert.match(data.backendDirect, /^(BLOCKED:|TIMEOUT$)/);
    assert.match(data.hostMongo, /^BLOCKED:/);
    assert.match(data.externalIp, /^BLOCKED:/);

    console.log('PHASE8_ESCAPE_REPORT=' + JSON.stringify(data, null, 2));
  } finally {
    if (wsId) {
      await containerManager.stopEnvironment(wsId).catch(() => {});
      await containerManager.removeVolume(wsId).catch(() => {});
      await deleteWorkspace(wsId).catch(() => {});
    }
    await containerManager.cleanupOrphans({ includeVolumes: true }).catch(() => {});
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.db.dropDatabase().catch(() => {});
    }
    await disconnectDatabase().catch(() => {});
  }
});
