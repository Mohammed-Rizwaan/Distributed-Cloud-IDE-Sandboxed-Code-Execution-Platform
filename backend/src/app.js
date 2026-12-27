import express from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { isMemoryMode } from './config/db.js';
import { containerManager } from './services/containerManager.js';
import { ptyManager } from './services/ptyManager.js';
import { loadSeccompProfile } from './services/sandboxPolicy.js';
import { yjsRelay } from './ws/yjsRelay.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { createRateLimiter } from './middleware/rateLimiter.js';
import { templatesRouter } from './routes/templates.js';
import { workspacesRouter } from './routes/workspaces.js';
import { runnerRouter } from './routes/runner.js';

/**
 * Builds and configures the Express application without binding a network port.
 * Exported separately so tests can exercise routes cleanly.
 */
export function createApp() {
  const app = express();

  app.use(securityHeaders);
  app.use(cors({ origin: env.corsOrigin }));
  app.use(express.json({ limit: '2mb' }));
  app.use('/api', createRateLimiter({ windowMs: 60_000, maxRequests: 300 }));

  app.get('/api/health', async (_req, res) => {
    const dockerReachable = await containerManager.pingDocker();
    let seccompValid = false;
    try {
      seccompValid = loadSeccompProfile().valid;
    } catch {
      seccompValid = false;
    }
    res.json({
      status: 'ok',
      databaseMode: isMemoryMode() ? 'memory' : 'mongodb',
      containerEngine: dockerReachable ? 'docker' : 'local-sandbox',
      seccompLoaded: seccompValid,
      activeEnvironments: containerManager.activeEnvironments.size,
      activeTerminals: ptyManager.sessions.size,
      collaboration: yjsRelay.getStats(),
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/templates', templatesRouter);
  app.use('/api/workspaces', workspacesRouter);
  app.use('/api/runner', runnerRouter);

  app.use((err, _req, res, _next) => {
    console.error('[api-error]', err);
    res.status(err.status || 500).json({
      error: err.message || 'Internal Server Error',
    });
  });

  return app;
}
