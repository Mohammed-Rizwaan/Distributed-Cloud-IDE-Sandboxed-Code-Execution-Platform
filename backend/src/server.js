import http from 'node:http';
import { env } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { seedTemplates } from './services/workspaceStore.js';
import { containerManager } from './services/containerManager.js';
import { createApp } from './app.js';
import { attachWebSocketRouter } from './ws/wsRouter.js';

async function bootstrap() {
  const dbInfo = await connectDatabase();
  await seedTemplates();
  const dockerReady = await containerManager.pingDocker();

  const app = createApp();
  const server = http.createServer(app);
  attachWebSocketRouter(server);

  server.listen(env.port, () => {
    console.log(
      `[cloud-ide-backend] Listening on http://localhost:${env.port} | DB: ${dbInfo.mode} | Sandbox: ${dockerReady ? 'docker' : 'local-sandbox'} | WS: /ws/pty, /ws/lsp, /ws/yjs, /ws/exec`
    );
  });

  const shutdown = async (signal) => {
    console.log(`[cloud-ide-backend] Received ${signal}, shutting down gracefully...`);
    await containerManager.cleanupAll();
    await disconnectDatabase();
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[cloud-ide-backend] Fatal startup error:', err);
  process.exit(1);
});
