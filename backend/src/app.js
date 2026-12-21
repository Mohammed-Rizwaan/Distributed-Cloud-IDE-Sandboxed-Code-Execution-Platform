import express from 'express';
import cors from 'cors';
import { env } from './config/env.js';
import { pingDatabase } from './config/db.js';
import { containerManager } from './services/containerManager.js';
import { loadSeccompProfile } from './services/sandboxPolicy.js';
import { yjsRelay } from './ws/yjsRelay.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { createRateLimiter } from './middleware/rateLimiter.js';
import { enforceSameSiteOrigin } from './middleware/requireAuth.js';
import { authRouter } from './routes/auth.js';
import { templatesRouter } from './routes/templates.js';
import { workspacesRouter } from './routes/workspaces.js';

/**
 * Builds and configures the Express application without binding a network port.
 */
export function createApp() {
  const app = express();

  // Only trust X-Forwarded-For / X-Real-IP when running behind a trusted reverse proxy (e.g. Nginx in Compose)
  app.set('trust proxy', env.trustProxy ? 'loopback, linklocal, uniquelocal' : false);

  app.use(securityHeaders);
  app.use(
    cors({
      credentials: true,
      origin(origin, callback) {
        // Allow non-browser same-machine requests (no Origin header)
        if (!origin) {
          callback(null, true);
          return;
        }
        if (env.allowedOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        const err = new Error('Origin not allowed by CORS');
        err.status = 403;
        callback(err);
      },
    })
  );
  app.use(express.json({ limit: '2mb' }));
  app.use('/api', enforceSameSiteOrigin);
  app.use('/api', createRateLimiter({ windowMs: 60_000, maxRequests: 300 }));

  app.get('/api/health', async (_req, res) => {
    const [mongoReachable, dockerReachable] = await Promise.all([
      pingDatabase(),
      containerManager.pingDocker(),
    ]);

    let seccompValid = false;
    try {
      seccompValid = loadSeccompProfile().valid;
    } catch {
      seccompValid = false;
    }

    const healthy = mongoReachable && dockerReachable;
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      database: mongoReachable ? 'ok' : 'unavailable',
      docker: dockerReachable ? 'ok' : 'unavailable',
      seccompLoaded: seccompValid,
      activeEnvironments: containerManager.activeEnvironments.size,
      collaboration: yjsRelay.getStats(),
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/templates', templatesRouter);
  app.use('/api/workspaces', workspacesRouter);

  // Safe error handler: never expose stack traces or host paths to clients
  app.use((err, _req, res, _next) => {
    console.error('[api-error]', err);
    const status = err.status || 500;
    let message = 'Internal Server Error';

    if (status < 500) {
      message = err.message || 'Bad Request';
    } else if (status === 503) {
      message = err.message || 'Service Unavailable';
    }

    // Defensive strip in case a host path leaked into a 4xx/503 message
    if (/[a-zA-Z]:\\|\\\\\.\\pipe\\/.test(message)) {
      message = status >= 500 ? 'Internal Server Error' : 'Bad Request';
    }

    res.status(status).json({ error: message });
  });

  return app;
}
