import { type AiClient, AnthropicClient, MockAiClient } from './ai.js';
import { buildApp } from './app.js';
import { type Config, loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { requeueStale, startWorker } from './jobs.js';
import { createJobHandlers } from './studio.js';

function createAi(config: Config): AiClient | null {
  if (config.aiMock) return new MockAiClient();
  if (config.anthropicApiKey) return new AnthropicClient(config.anthropicApiKey, config.aiModel);
  return null;
}

async function main() {
  const config = loadConfig();
  const db = createPool(config.databaseUrl);

  const applied = await migrate(db);
  if (applied.length > 0) console.log(`已套用資料庫遷移：${applied.join(', ')}`);

  const ai = createAi(config);
  console.log(ai ? `AI：${ai.mock ? '模擬模式（不呼叫 API）' : `Claude API，模型 ${ai.model}`}` : 'AI：尚未設定 ANTHROPIC_API_KEY，生成功能停用');

  const app = await buildApp({ config, db, ai });

  const requeued = await requeueStale(db);
  if (requeued > 0) app.log.info(`已重新排入 ${requeued} 個中斷的任務`);
  const worker = startWorker(
    db,
    createJobHandlers({ db, ai, converterUrl: config.converterUrl, filesDir: config.filesDir }),
    { concurrency: 2, log: (msg) => app.log.info(msg) },
  );

  await app.listen({ host: '0.0.0.0', port: config.port });

  const shutdown = async (signal: string) => {
    app.log.info(`收到 ${signal}，正在關閉…`);
    await app.close();
    await worker.stop();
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
