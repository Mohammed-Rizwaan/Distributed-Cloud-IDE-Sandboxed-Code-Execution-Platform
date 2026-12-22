import http from 'node:http';
import { env } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { seedTemplates } from './services/workspaceStore.js';
import { containerManager } from './services/containerManager.js';
import { createApp } from './app.js';
import { attachWebSocketRouter } from './ws/wsRouter.js';
import { yjsRelay } from './ws/yjsRelay.js';

async function bootstrap() {
  const dbInfo = await connectDatabase();
  await seedTemplates();

  await containerManager.requireDocker();
  await containerManager.ensureSandboxImage();
  const orphansRemoved = await containerManager.cleanupOrphans();
  containerManager.startIdleReaper();

  const app = createApp();
  const server = http.createServer(app);
  attachWebSocketRouter(server);

  server.listen(env.port, env.host, () => {
    console.log(
      `[cloud-ide-backend] Listening on http://${env.host}:${env.port} | DB: ${dbInfo.dbName} | Sandbox: docker (${env.sandboxImage}, scope=${env.containerLabelScope}, orphansRemoved=${orphansRemoved}) | WS: /ws/pty (Phase 2), /ws/lsp, /ws/yjs`
    );
  });

  const shutdown = async (signal) => {
    console.log(`[cloud-ide-backend] Received ${signal}, shutting down gracefully...`);
    await yjsRelay.flushAll();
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
  console.error('[cloud-ide-backend] Fatal startup error:', err.message);
  process.exit(1);
});
