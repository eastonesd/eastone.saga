// AIDPF 轉檔服務（Phase 1）：目前只提供健康檢查，確認 Chromium 與繁體中文字型都在。
// Markdown → PDF 的轉檔端點會在 Phase 2 加入。
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PORT = Number(process.env.PORT ?? 3001);
const BROWSER = process.env.CHROMIUM_PATH ?? 'chromium';

async function chromiumVersion() {
  try {
    const { stdout } = await run(BROWSER, ['--version'], { timeout: 5000 });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function hasTraditionalChineseFont() {
  try {
    const { stdout } = await run('fc-list', [':lang=zh-tw', 'family'], { timeout: 5000 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    const [chromium, cjkFont] = await Promise.all([chromiumVersion(), hasTraditionalChineseFont()]);
    const ok = Boolean(chromium) && cjkFont;
    res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: ok ? 'ok' : 'down', chromium, cjkFont }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '0.0.0.0', () => console.log(`轉檔服務已啟動：port ${PORT}`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
