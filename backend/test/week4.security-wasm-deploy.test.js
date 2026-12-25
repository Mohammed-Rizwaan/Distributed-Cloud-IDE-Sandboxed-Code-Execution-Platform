import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSecurityAudit } from '../src/services/securityAuditor.js';
import { createRateLimiter } from '../src/middleware/rateLimiter.js';
import { securityHeaders } from '../src/middleware/securityHeaders.js';
import { compileExpressionToWasm } from '../../frontend/src/services/wasmRunner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

test('Automated security audit passes 100% of container escape and isolation checks', async () => {
  const report = await runSecurityAudit();
  assert.equal(report.status, 'PASS', JSON.stringify(report.checks.filter((c) => c.status !== 'PASS')));
  assert.equal(report.failed, 0);
  assert.equal(report.score, 100);
  assert.ok(report.total >= 11);
});

test('Offline WebAssembly compiler emits valid .wasm modules executed natively', async () => {
  const cases = [
    ['(12 + 30) * 2', 84],
    ['100 / 4 + 7', 32],
    ['(50 - 8) / 6', 7],
  ];

  for (const [expr, expected] of cases) {
    const bytes = compileExpressionToWasm(expr);
    // Verify WASM magic header (\0asm)
    assert.deepEqual(Array.from(bytes.slice(0, 4)), [0x00, 0x61, 0x73, 0x6d]);
    const { instance } = await WebAssembly.instantiate(bytes);
    assert.equal(instance.exports.eval(), expected);
  }

  assert.throws(() => compileExpressionToWasm('process.exit(1)'), /Only integer/i);
});

test('Deployment manifests enforce sticky WebSocket routing, internal network isolation, and non-root users', () => {
  const nginx = fs.readFileSync(path.join(ROOT, 'nginx.conf'), 'utf8');
  assert.match(nginx, /ip_hash;/);
  assert.match(nginx, /location \/ws\//);
  assert.match(nginx, /proxy_buffering off;/);
  assert.match(nginx, /Upgrade \$http_upgrade;/);

  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /internal:\s*true/);
  assert.match(compose, /cap_drop:\s*\r?\n\s*-\s*ALL/);
  assert.match(compose, /no-new-privileges:true/);

  const backendDockerfile = fs.readFileSync(path.join(ROOT, 'backend/Dockerfile'), 'utf8');
  assert.match(backendDockerfile, /USER app:app/);

  const sandboxDockerfile = fs.readFileSync(path.join(ROOT, 'sandbox/Dockerfile.sandbox'), 'utf8');
  assert.match(sandboxDockerfile, /USER sandbox:sandbox/);
});

test('securityHeaders and createRateLimiter enforce HTTP hardening and 429 throttling', () => {
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader: (k, v) => { headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let nextCalls = 0;
  securityHeaders({}, res, () => { nextCalls++; });
  assert.equal(nextCalls, 1);
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['X-Frame-Options'], 'DENY');

  const limiter = createRateLimiter({ windowMs: 1000, maxRequests: 2 });
  const req = { ip: '10.0.0.1' };
  limiter(req, res, () => { nextCalls++; });
  limiter(req, res, () => { nextCalls++; });
  assert.equal(nextCalls, 3);
  limiter(req, res, () => { nextCalls++; });
  assert.equal(res.statusCode, 429);
  assert.match(res.body.error, /Rate limit exceeded/i);
});
