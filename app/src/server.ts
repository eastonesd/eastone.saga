import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';

async function main() {
  const config = loadConfig();
  const db = createPool(config.databaseUrl);

  const applied = await migrate(db);
  if (applied.length > 0) console.log(`已套用資料庫遷移：${applied.join(', ')}`);

  const app = await buildApp({ config, db });
  await app.listen({ host: '0.0.0.0', port: config.port });

  const shutdown = async (signal: string) => {
    app.log.info(`收到 ${signal}，正在關閉…`);
    await app.close();
    await db.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
