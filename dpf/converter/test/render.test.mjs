// 需要瀏覽器：設定 CHROMIUM_PATH 才會執行 PDF 測試，否則只跑 HTML 測試。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createConverterServer, renderHtml } from '../server.mjs';

describe('HTML 產生', () => {
  it('Markdown 內嵌的 HTML 會被跳脫，不會執行', () => {
    const html = renderHtml('<b>標題</b>', '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
    assert.ok(!html.includes('<script>alert'));
    assert.ok(!html.includes('<img src=x'));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(html.includes('<title>&lt;b&gt;標題&lt;/b&gt;</title>'));
  });

  it('中文標點結尾的粗體正常顯示，單一換行保留', () => {
    const html = renderHtml('t', '先放心：**漏跟進通常不是你不夠勤快。**這套工具\n\n> 客戶：陳美玲\n> 等級：B');
    assert.ok(html.includes('<strong>漏跟進通常不是你不夠勤快。</strong>'));
    assert.ok(!html.includes('**'));
    assert.match(html, /陳美玲<br>/);
  });

  it('禁止任何外部資源', () => {
    assert.match(renderHtml('t', 'x'), /default-src 'none'/);
  });
});

const browser = process.env.CHROMIUM_PATH;
let hasPdftotext = true;
try { execFileSync('pdftotext', ['-v'], { stdio: 'ignore' }); } catch { hasPdftotext = false; }

describe('PDF 轉檔服務', { skip: browser ? false : '未設定 CHROMIUM_PATH' }, () => {
  let server;
  let base;
  before(async () => {
    server = createConverterServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  it('產生可開啟、含繁體中文文字的 PDF', async () => {
    const res = await fetch(`${base}/render`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '測試', markdown: '# 客戶追蹤工具包\n\n## 第一章\n\n這是繁體中文內容，包含標點「引號」。' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    const pdf = Buffer.from(await res.arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');

    if (hasPdftotext) {
      const file = path.join(mkdtempSync(path.join(tmpdir(), 'pdf-')), 'a.pdf');
      writeFileSync(file, pdf);
      const text = execFileSync('pdftotext', [file, '-'], { encoding: 'utf8' });
      assert.match(text, /客戶追蹤工具包/);
      assert.match(text, /這是繁體中文內容，包含標點「引號」。/);
    }
  });

  it('空內容與錯誤格式回 400', async () => {
    const empty = await fetch(`${base}/render`, { method: 'POST', body: JSON.stringify({ markdown: '  ' }) });
    assert.equal(empty.status, 400);
    const bad = await fetch(`${base}/render`, { method: 'POST', body: '{not json' });
    assert.equal(bad.status, 400);
  });

  it('健康檢查回報瀏覽器與字型', async () => {
    const body = await (await fetch(`${base}/health`)).json();
    assert.ok(body.chromium);
    assert.equal(typeof body.cjkFont, 'boolean');
  });
});
