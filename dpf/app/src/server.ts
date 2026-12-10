import { type AiClient, AnthropicClient, MockAiClient } from './ai.js';
import { buildApp } from './app.js';
import { type Config, loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { requeueStale, startWorker } from './jobs.js';
import { createJobHandlers } from './studio.js';
import { startArthurInbox } from './arthurInbox.js';
import { createMarketingHandler } from './marketing.js';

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
  const studioDeps = { db, ai, converterUrl: config.converterUrl, filesDir: config.filesDir };
  const worker = startWorker(
    db,
    { ...createJobHandlers(studioDeps), marketing: createMarketingHandler(studioDeps) },
    { concurrency: 2, log: (msg) => app.log.info(msg) },
  );

  await app.listen({ host: '0.0.0.0', port: config.port });

  // LINE → A.R.T.H.U.R. → DPF：有設定才啟動
  const inboxUrl = process.env.ARTHUR_INBOX_URL?.trim(), inboxToken = process.env.ARTHUR_INBOX_TOKEN?.trim();
  const inbox = inboxUrl && inboxToken
    ? startArthurInbox({ db, ai, converterUrl: config.converterUrl, filesDir: config.filesDir }, { url: inboxUrl, token: inboxToken, log: (m) => app.log.info(m) })
    : null;
  app.log.info(inbox ? 'A.R.T.H.U.R. 收件匣：已啟動（每分鐘檢查 LINE 送來的需求）' : 'A.R.T.H.U.R. 收件匣：未設定，略過');

  const shutdown = async (signal: string) => {
    app.log.info(`收到 ${signal}，正在關閉…`);
    inbox?.stop();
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
