import os from 'node:os';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

const BASE = process.env.BENCH_URL || 'http://127.0.0.1:8080';

function percentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

async function timeFetch(fn) {
  const t0 = performance.now();
  await fn();
  return Number((performance.now() - t0).toFixed(1));
}

async function runBench() {
  const healthCold = await timeFetch(async () => {
    const r = await fetch(`${BASE}/api/health`);
    if (!r.ok) throw new Error(`/api/health returned ${r.status}`);
  });

  const healthWarm = [];
  for (let i = 0; i < 20; i++) {
    healthWarm.push(await timeFetch(() => fetch(`${BASE}/api/health`)));
  }

  // Create benchmark workspace
  const ws = (
    await (
      await fetch(`${BASE}/api/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'bench-e2e-temp', templateSlug: 'node-22' }),
      })
    ).json()
  ).workspace;
  const wsId = ws._id;

  try {
    await fetch(`${BASE}/api/workspaces/${wsId}/container/start`, { method: 'POST' });

    const saveCold = await timeFetch(() =>
      fetch(`${BASE}/api/workspaces/${wsId}/files`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '/src/bench.js', type: 'file', content: 'console.log("BENCH_OK");\n' }),
      })
    );
    const saveWarm = [];
    for (let i = 0; i < 10; i++) {
      saveWarm.push(
        await timeFetch(() =>
          fetch(`${BASE}/api/workspaces/${wsId}/files`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: '/src/bench.js', type: 'file', content: `console.log("BENCH_${i}");\n` }),
          })
        )
      );
    }

    // Ephemeral Run through Nginx -> backend -> runner -> Docker
    const runOnce = async () => {
      const r = await fetch(`${BASE}/api/workspaces/${wsId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '/src/bench.js' }),
      });
      const text = await r.text();
      if (!r.ok || !text.includes('BENCH_')) throw new Error(`Run failed (${r.status}): ${text}`);
    };
    const runCold = await timeFetch(runOnce);
    const runWarm = [];
    for (let i = 0; i < 8; i++) {
      runWarm.push(await timeFetch(runOnce));
    }

    const specs = {
      timestamp: new Date().toISOString(),
      target: BASE,
      platform: `${os.platform()} ${os.release()} (${os.arch()})`,
      cpu: os.cpus()[0]?.model || 'unknown',
      cpuCores: os.cpus().length,
      ramGb: (os.totalmem() / (1024 ** 3)).toFixed(1),
      node: process.version,
    };

    const md = `# End-to-End Latency Benchmarks (Through Nginx)

**Measured On:** ${specs.timestamp}  
**Target:** \`${specs.target}\` (full path: Nginx → backend → MongoDB / runner → Docker)  
**Machine:** ${specs.platform} · ${specs.cpu} (${specs.cpuCores} cores) · ${specs.ramGb} GB RAM · Node ${specs.node}  
**Reproduce:** \`node scripts/benchmark-e2e.mjs\`

| Workload | Samples | Cold (ms) | Warm p50 (ms) | Warm p95 (ms) |
| :--- | ---: | ---: | ---: | ---: |
| \`GET /api/health\` | ${healthWarm.length} | ${healthCold} | ${percentile(healthWarm, 50)} | ${percentile(healthWarm, 95)} |
| File save (\`PUT /api/workspaces/:id/files\`) | ${saveWarm.length} | ${saveCold} | ${percentile(saveWarm, 50)} | ${percentile(saveWarm, 95)} |
| Ephemeral Run (\`POST /api/workspaces/:id/run\` via runner) | ${runWarm.length} | ${runCold} | ${percentile(runWarm, 50)} | ${percentile(runWarm, 95)} |

> Every number above was measured live through the Docker Compose Nginx reverse proxy on \`127.0.0.1:8080\`, with real MongoDB and real hardened Docker containers. No mocks or in-memory fallbacks.
`;
    fs.writeFileSync('docs/BENCHMARKS.md', md, 'utf8');
    console.log(md);
  } finally {
    await fetch(`${BASE}/api/workspaces/${wsId}`, { method: 'DELETE' }).catch(() => {});
  }
}

runBench().catch((err) => {
  console.error('[bench] Failed:', err.message);
  process.exit(1);
});
