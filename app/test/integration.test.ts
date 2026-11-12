/**
 * 需要真實 PostgreSQL。設定 TEST_DATABASE_URL 才會執行，否則自動略過。
 * 例：TEST_DATABASE_URL=postgres://aidpf:pw@localhost:5432/aidpf_test npm test
 * 注意：會清空該資料庫的 public schema，請勿指向正式資料庫。
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db.js';

const url = process.env.TEST_DATABASE_URL;

describe('整合測試（PostgreSQL）', { skip: url ? false : '未設定 TEST_DATABASE_URL' }, () => {
  let db: Db;
  let app: FastifyInstance;
  const config: Config = {
    port: 0,
    databaseUrl: url ?? '',
    adminUsername: 'admin',
    adminPassword: 'integration-test-pw',
    sessionSecret: 's'.repeat(40),
    wordpressUrl: 'http://unused',
    converterUrl: 'http://unused',
    secureCookies: false,
    anthropicApiKey: '',
    aiModel: 'claude-sonnet-5-5',
    aiMock: false,
    filesDir: '/tmp/aidpf-test-files',
  };

  before(async () => {
    db = createPool(url!);
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    app = await buildApp({
      config,
      db,
      ai: null,
      logger: false,
      checks: [{ key: 'fake', label: '假服務', check: async () => ({ key: 'fake', label: '假服務', level: 'ok', detail: '正常' }) }],
    });
  });

  after(async () => {
    await app?.close();
    await db?.end();
  });

  it('遷移可重複執行', async () => {
    assert.deepEqual(await migrate(db), ['001_init.sql', '002_production.sql', '003_store.sql', '004_marketing.sql']);
    assert.deepEqual(await migrate(db), []);
  });

  it('商品狀態只接受 8 種合法值', async () => {
    await assert.rejects(db.query(`INSERT INTO products (title, status) VALUES ('x', 'live')`), /check constraint/);
    await assert.rejects(db.query(`INSERT INTO products (title) VALUES ('   ')`), /check constraint/);
  });

  it('/healthz 不需登入', async () => {
    const res = await app.inject({ url: '/healthz' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'ok' });
  });

  it('未登入會被導向登入頁，API 回 401', async () => {
    const page = await app.inject({ url: '/' });
    assert.equal(page.statusCode, 302);
    assert.equal(page.headers.location, '/login');
    const api = await app.inject({ url: '/api/health' });
    assert.equal(api.statusCode, 401);
  });

  it('密碼錯誤會拒絕並寫入稽核紀錄', async () => {
    const res = await app.inject({ method: 'POST', url: '/login', payload: 'username=admin&password=nope',
      headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(res.statusCode, 401);
    const { rows } = await db.query(`SELECT action FROM audit_log WHERE action = 'login_failed'`);
    assert.equal(rows.length, 1);
  });

  it('登入成功後可看到總覽與商品頁，資料來自資料庫', async () => {
    const login = await app.inject({ method: 'POST', url: '/login',
      payload: `username=admin&password=${config.adminPassword}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '9.9.9.9' } });
    assert.equal(login.statusCode, 302);
    const setCookie = String(login.headers['set-cookie']);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(';')[0]!;

    const empty = await app.inject({ url: '/products', headers: { cookie } });
    assert.match(empty.body, /目前沒有商品/);

    await db.query(`INSERT INTO products (title, status) VALUES ('<b>客戶追蹤工具包</b>', 'draft')`);
    const listed = await app.inject({ url: '/products', headers: { cookie } });
    assert.match(listed.body, /&lt;b&gt;客戶追蹤工具包&lt;\/b&gt;/);
    assert.match(listed.body, /草稿/);

    const dash = await app.inject({ url: '/', headers: { cookie } });
    assert.equal(dash.statusCode, 200);
    assert.match(dash.body, /共 1 件/);
    assert.match(dash.body, /假服務/);
    assert.equal(dash.headers['x-frame-options'], 'DENY');

    const health = await app.inject({ url: '/api/health', headers: { cookie } });
    assert.equal(health.json().overall, 'ok');
  });

  it('連續失敗 5 次後鎖定登入', async () => {
    const attempt = () => app.inject({ method: 'POST', url: '/login', payload: 'username=admin&password=bad',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, remoteAddress: '10.0.0.5' });
    for (let i = 0; i < 5; i++) assert.equal((await attempt()).statusCode, 401);
    assert.equal((await attempt()).statusCode, 429);
  });
});
