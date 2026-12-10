import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SESSION_TTL_MS, createSessionToken, credentialsMatch, verifySessionToken } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { converterCheck, overallLevel, runCheck, wordpressCheck, type CheckResult } from '../src/health.js';
import { LoginRateLimiter } from '../src/rateLimit.js';
import { escapeHtml } from '../src/views.js';

const SECRET = 'x'.repeat(40);

describe('登入工作階段', () => {
  it('有效 token 可驗證並取回使用者', () => {
    const token = createSessionToken('管理員', SECRET);
    assert.equal(verifySessionToken(token, SECRET), '管理員');
  });

  it('過期 token 會被拒絕', () => {
    const issued = Date.now() - SESSION_TTL_MS - 1000;
    assert.equal(verifySessionToken(createSessionToken('admin', SECRET, issued), SECRET), null);
  });

  it('竄改內容或用錯密鑰都會被拒絕', () => {
    const token = createSessionToken('admin', SECRET);
    const [user, exp, sig] = token.split('.');
    const forgedUser = Buffer.from('attacker').toString('base64url');
    assert.equal(verifySessionToken(`${forgedUser}.${exp}.${sig}`, SECRET), null);
    assert.equal(verifySessionToken(`${user}.${Number(exp) + 9e9}.${sig}`, SECRET), null);
    assert.equal(verifySessionToken(token, 'y'.repeat(40)), null);
    assert.equal(verifySessionToken('garbage', SECRET), null);
    assert.equal(verifySessionToken(undefined, SECRET), null);
  });

  it('帳密比對', () => {
    const expected = { username: 'admin', password: 'correct-horse' };
    assert.equal(credentialsMatch({ username: 'admin', password: 'correct-horse' }, expected), true);
    assert.equal(credentialsMatch({ username: 'admin', password: 'wrong' }, expected), false);
    assert.equal(credentialsMatch({ username: 'other', password: 'correct-horse' }, expected), false);
  });
});

describe('登入失敗限制', () => {
  it('5 次失敗後鎖定，時間窗過後解除', () => {
    const limiter = new LoginRateLimiter(5, 1000);
    for (let i = 0; i < 5; i++) limiter.recordFailure('1.2.3.4', 0);
    assert.equal(limiter.isBlocked('1.2.3.4', 10), true);
    assert.equal(limiter.isBlocked('5.6.7.8', 10), false);
    assert.equal(limiter.isBlocked('1.2.3.4', 1500), false);
  });

  it('成功登入後重置', () => {
    const limiter = new LoginRateLimiter(2, 1000);
    limiter.recordFailure('ip', 0);
    limiter.recordFailure('ip', 0);
    limiter.reset('ip');
    assert.equal(limiter.isBlocked('ip', 1), false);
  });
});

describe('設定檢查', () => {
  const valid = {
    DATABASE_URL: 'postgres://x',
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'a-long-password',
    SESSION_SECRET: 'z'.repeat(32),
  };

  it('完整設定可通過', () => {
    assert.equal(loadConfig(valid).adminUsername, 'admin');
  });

  it('缺值、預設文字、太短的密碼都會報錯', () => {
    assert.throws(() => loadConfig({ ...valid, DATABASE_URL: '' }), /缺少環境變數 DATABASE_URL/);
    assert.throws(() => loadConfig({ ...valid, ADMIN_PASSWORD: '請改成至少12字元的密碼' }), /預設文字/);
    assert.throws(() => loadConfig({ ...valid, ADMIN_PASSWORD: 'short' }), /至少需要 12/);
    assert.throws(() => loadConfig({ ...valid, SESSION_SECRET: 'short' }), /至少需要 32/);
  });
});

describe('HTML 跳脫', () => {
  it('跳脫特殊字元', () => {
    assert.equal(escapeHtml(`<script>alert("x")&'</script>`), '&lt;script&gt;alert(&quot;x&quot;)&amp;&#39;&lt;/script&gt;');
  });
});

describe('健康檢查', () => {
  const result = (level: CheckResult['level']): CheckResult => ({ key: 'k', label: 'l', level, detail: '', ms: 0 });

  it('整體狀態取最差的一項', () => {
    assert.equal(overallLevel([result('ok'), result('ok')]), 'ok');
    assert.equal(overallLevel([result('ok'), result('warn')]), 'warn');
    assert.equal(overallLevel([result('warn'), result('down')]), 'down');
  });

  it('檢查拋出例外時轉為 down，不中斷', async () => {
    const r = await runCheck('x', 'X', async () => {
      throw new Error('連線被拒');
    });
    assert.equal(r.level, 'down');
    assert.equal(r.detail, '連線被拒');
  });

  const fakeFetch = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    (async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;

  it('WordPress：已啟用 WooCommerce', async () => {
    const r = await wordpressCheck('http://wp', fakeFetch(200, { namespaces: ['wp/v2', 'wc/v3'] }))();
    assert.equal(r.level, 'ok');
  });

  it('WordPress：未安裝 WooCommerce 時提醒執行 wp-setup', async () => {
    const r = await wordpressCheck('http://wp', fakeFetch(200, { namespaces: ['wp/v2'] }))();
    assert.equal(r.level, 'warn');
    assert.match(r.detail, /wp-setup/);
  });

  it('WordPress：尚未安裝（導向 install.php）', async () => {
    const fetchImpl = (async () =>
      new Response(null, { status: 302, headers: { location: 'http://wp/wp-admin/install.php' } })) as unknown as typeof fetch;
    const r = await wordpressCheck('http://wp', fetchImpl)();
    assert.equal(r.level, 'warn');
    assert.match(r.detail, /尚未安裝/);
  });

  it('轉檔服務：缺字型時判定異常', async () => {
    const ok = await converterCheck('http://c', fakeFetch(200, { chromium: 'Chromium 130', cjkFont: true }))();
    const noFont = await converterCheck('http://c', fakeFetch(200, { chromium: 'Chromium 130', cjkFont: false }))();
    assert.equal(ok.level, 'ok');
    assert.equal(noFont.level, 'down');
  });
});
