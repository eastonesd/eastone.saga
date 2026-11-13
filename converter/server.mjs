// AIDPF 轉檔服務：Markdown → PDF（Chromium 列印），內建繁體中文字型。
// 只在 Docker 內部網路提供服務，不對外開放連接埠。
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import MarkdownIt from 'markdown-it';
import cjkFriendly from 'markdown-it-cjk-friendly';
import puppeteer from 'puppeteer-core';
import * as shopee from './shopee.mjs';

const run = promisify(execFile);
const PORT = Number(process.env.PORT ?? 3001);
const BROWSER = process.env.CHROMIUM_PATH ?? 'chromium';
const MAX_BODY = 5 * 1024 * 1024;

// html:false：Markdown 裡的 HTML 一律當純文字，避免內容夾帶腳本
// cjkFriendly：讓「**粗體。**」這種以中文標點結尾的粗體正常顯示（標準 Markdown 不支援）
// breaks：單一換行就換行（中文段落換行若被合併，會多出不該有的空白）
const md = new MarkdownIt({ html: false, linkify: true, typographer: false, breaks: true }).use(cjkFriendly);

const escapeHtml = (s) =>
  String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export const PDF_CSS = `
@page { size: A4; margin: 22mm 20mm 24mm; }
html { font-family: "Noto Sans CJK TC", "Noto Sans TC", sans-serif; font-size: 11pt; line-height: 1.75; color: #1d1d1b; }
body { margin: 0; }
h1 { font-size: 26pt; line-height: 1.3; margin: 40mm 0 8mm; letter-spacing: .02em; }
h2 { font-size: 17pt; line-height: 1.4; margin: 0 0 6mm; padding-bottom: 2mm; border-bottom: 1.5pt solid #2f5d50; break-before: page; }
h3 { font-size: 13pt; margin: 7mm 0 2mm; color: #2f5d50; break-after: avoid; }
p, li { text-align: justify; orphans: 2; widows: 2; }
ul, ol { padding-left: 1.4em; }
li { margin: 1mm 0; }
blockquote { margin: 4mm 0; padding: 3mm 5mm; background: #f3f5f2; border-left: 3pt solid #2f5d50; break-inside: avoid; }
blockquote p { margin: 1mm 0; }
table { width: 100%; border-collapse: collapse; margin: 4mm 0; font-size: 10pt; break-inside: avoid; }
th, td { border: .75pt solid #c9cec8; padding: 1.8mm 2.5mm; text-align: left; vertical-align: top; min-width: 4.5em; }
th { background: #eef1ed; }
code { font-family: "Noto Sans Mono CJK TC", monospace; font-size: 9.5pt; background: #f3f3f1; padding: 0 1mm; }
pre { background: #f3f3f1; padding: 3mm; white-space: pre-wrap; break-inside: avoid; }
a { color: #2f5d50; }`;

export function renderHtml(title, markdown) {
  return `<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src 'self' file:">
<title>${escapeHtml(title)}</title><style>${PDF_CSS}</style></head>
<body>${md.render(markdown)}</body></html>`;
}

/**
 * 每次轉檔啟動一個獨立的無頭瀏覽器，轉完就關閉，彼此不共用狀態。
 * 頁面禁止任何對外網路請求，只能使用內嵌的樣式與系統字型。
 */
export async function renderPdf(title, markdown) {
  const dir = await mkdtemp(path.join(tmpdir(), 'aidpf-'));
  const browser = await puppeteer.launch({
    executablePath: BROWSER,
    headless: true,
    userDataDir: path.join(dir, 'profile'),
    timeout: 30_000,
    args: [
      '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-extensions',
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--no-first-run', '--no-default-browser-check',
    ],
  });
  try {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', (r) => (r.url().startsWith('data:') || r.url() === 'about:blank' ? r.continue() : r.abort()));
    await page.setContent(renderHtml(title, markdown), { waitUntil: 'load', timeout: 30_000 });
    await page.evaluateHandle('document.fonts.ready').catch(() => {});
    const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true, timeout: 60_000 });
    return Buffer.from(pdf);
  } finally {
    await browser.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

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

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('內容超過 5 MB 上限'), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createConverterServer() {
  return createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/health') {
        const [chromium, cjkFont] = await Promise.all([chromiumVersion(), hasTraditionalChineseFont()]);
        const ok = Boolean(chromium) && cjkFont;
        return json(res, ok ? 200 : 503, { status: ok ? 'ok' : 'down', chromium, cjkFont });
      }
      if (req.method === 'POST' && req.url === '/render') {
        const body = await readJson(req);
        if (typeof body?.markdown !== 'string' || !body.markdown.trim()) return json(res, 400, { error: '缺少 markdown' });
        const pdf = await renderPdf(String(body.title ?? '文件'), body.markdown);
        res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': pdf.length });
        return res.end(pdf);
      }
      // ── 蝦皮代讀（只在 Docker 內部網路，由後台呼叫）──
      if (req.method === 'GET' && req.url === '/shopee/status') return json(res, 200, await shopee.status());
      if (req.method === 'POST' && req.url === '/shopee/login') return json(res, 200, await shopee.startLogin());
      if (req.method === 'POST' && req.url === '/shopee/login/refresh') return json(res, 200, { ok: Boolean(await shopee.refreshLogin()) });
      if (req.method === 'GET' && req.url === '/shopee/qr.png') {
        const png = shopee.qrImage();
        if (!png) return json(res, 404, { error: '還沒有登入畫面' });
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        return res.end(png);
      }
      if (req.method === 'POST' && req.url === '/shopee/read') {
        const body = await readJson(req);
        return json(res, 200, await shopee.readProduct(String(body?.url ?? '').trim()));
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err.status ?? (err instanceof SyntaxError ? 400 : 500);
      const isShopee = req.url?.startsWith('/shopee');
      console.error(isShopee ? '蝦皮代讀失敗：' : '轉檔失敗：', err.message);
      return json(res, status, { error: status === 500 && !isShopee ? 'PDF 產生失敗' : err.message });
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const server = createConverterServer();
  server.listen(PORT, '0.0.0.0', () => console.log(`轉檔服務已啟動：port ${PORT}`));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
