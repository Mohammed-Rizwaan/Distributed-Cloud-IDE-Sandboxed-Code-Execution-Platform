import express from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { isMemoryMode } from './config/db.js';
import { containerManager } from './services/containerManager.js';
import { templatesRouter } from './routes/templates.js';
import { workspacesRouter } from './routes/workspaces.js';

/**
 * Builds and configures the Express application without binding a network port.
 * Exported separately so tests can exercise routes cleanly.
 */
export function createApp() {
  const app = express();

  app.use(cors({ origin: env.corsOrigin }));
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', async (_req, res) => {
    const dockerReachable = await containerManager.pingDocker();
    res.json({
      status: 'ok',
      databaseMode: isMemoryMode() ? 'memory' : 'mongodb',
      containerEngine: dockerReachable ? 'docker' : 'local-sandbox',
      activeEnvironments: containerManager.activeEnvironments.size,
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/templates', templatesRouter);
  app.use('/api/workspaces', workspacesRouter);

  app.use((err, _req, res, _next) => {
    console.error('[api-error]', err);
    res.status(err.status || 500).json({
      error: err.message || 'Internal Server Error',
    });
  });

  return app;
}
