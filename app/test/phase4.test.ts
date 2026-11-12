/**
 * Phase 4 測試：AI 行銷文案（模組 F）與營運儀表板（模組 G）。
 * 文案流程需要 TEST_DATABASE_URL；訂單統計與毛利估算為純函式測試。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { MockAiClient } from '../src/ai.js';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { JobError, processNext } from '../src/jobs.js';
import {
  approveCopy, createMarketingHandler, copyRevisions, editCopy, listCopies, requestCopy, requestMissingCopies,
} from '../src/marketing.js';
import { COPY_KINDS, MARKETING_PROMPT_VERSION, marketingRequest, validateCopy } from '../src/marketingPrompts.js';
import {
  DEFAULT_ESTIMATES, estimateProfit, getEstimateSettings, loadOrders, periodRange, saveEstimateSettings, summarizeOrders,
} from '../src/operations.js';
import { formatMoney } from '../src/operationsViews.js';
import type { WcOrder } from '../src/woocommerce.js';

const url = process.env.TEST_DATABASE_URL;

const order = (o: Partial<WcOrder> & { id: number }): WcOrder => ({
  number: String(o.id), status: 'completed', currency: 'TWD', total: '890.00', date_created_gmt: '2026-11-10T03:00:00',
  payment_method_title: '銀行轉帳', line_items: [{ product_id: 100, name: '客戶追蹤工具包', quantity: 1, total: '890.00' }], refunds: [], ...o,
});

const emptyAi = { calls: 0, failed: 0, mockCalls: 0, unknownCost: 0, totalUsd: 0, byPurpose: [], finishedProducts: 0, avgProductionUsd: null };

describe('營運統計（純函式）', () => {
  it('營業額只算已完成訂單；退款分開；排行依金額', () => {
    const s = summarizeOrders([
      order({ id: 1 }),
      order({ id: 2, total: '1780.00', line_items: [{ product_id: 100, name: '客戶追蹤工具包', quantity: 2, total: '1780.00' }], refunds: [{ id: 9, total: '-890.00' }] }),
      order({ id: 3, status: 'on-hold' }),
      order({ id: 4, status: 'refunded', refunds: [{ id: 10, total: '-890.00' }] }),
      order({ id: 5, total: '490.00', line_items: [{ product_id: 200, name: '話術手冊', quantity: 1, total: '490.00' }] }),
    ]);
    assert.equal(s.orderCount, 5);
    assert.equal(s.completedCount, 3);
    assert.equal(s.completedCents, 316000);
    assert.equal(s.completedRefundCents, 89000);
    assert.equal(s.refundCents, 178000); // 含整筆退款的訂單
    assert.equal(s.netCents, 227000);
    assert.deepEqual(s.ranking.map((r) => [r.name, r.quantity]), [['客戶追蹤工具包', 3], ['話術手冊', 1]]);
    assert.equal(s.statusCounts['on-hold'], 1);
  });

  it('估算毛利 = 淨營業額 − 手續費 − AI 成本；讀取失敗或外幣時不估算', () => {
    const orders = { ok: true as const, truncated: false, summary: summarizeOrders([order({ id: 1, total: '1000.00' })]) };
    const ai = { ...emptyAi, totalUsd: 0.5 };
    const p = estimateProfit(orders, ai, { feePercent: 2.75, feeFixedTwd: 5, usdTwd: 32 });
    assert.ok(p.ok);
    assert.deepEqual(p.value, { netCents: 100000, feeCents: 2750 + 500, aiCents: 1600, grossCents: 100000 - 3250 - 1600 });

    const failed = estimateProfit({ ok: false, error: '連不上' }, ai, DEFAULT_ESTIMATES);
    assert.equal(failed.ok, false);
    const usd = estimateProfit({ ok: true, truncated: false, summary: summarizeOrders([order({ id: 1, currency: 'USD' })]) }, ai, DEFAULT_ESTIMATES);
    assert.ok(!usd.ok && /USD/.test(usd.reason));
  });

  it('期間以台灣時間切月份；金額格式', () => {
    const now = new Date('2026-11-01T01:00:00Z'); // 台灣時間 11/1 09:00
    assert.equal(periodRange('month', now).after!.toISOString(), '2026-10-31T16:00:00.000Z');
    const last = periodRange('last-month', now);
    assert.equal(last.after!.toISOString(), '2026-09-30T16:00:00.000Z');
    assert.equal(last.before!.toISOString(), '2026-10-31T16:00:00.000Z');
    assert.deepEqual(periodRange('all', now), {});
    assert.equal(formatMoney(123400), 'NT$1,234');
    assert.equal(formatMoney(-5050), '−NT$50.50');
  });

  it('文案提示詞：禁止捏造、只用商店價格與連結；結構檢查', () => {
    const req = marketingRequest(
      {
        brief: { title: '工具包', audience: '業務員', product_type: 'PDF', pain_points: '', problem: '', language: 'zh-TW', target_price_twd: 890, reference_notes: '', special_requests: '' },
        plan: { positioning: '定位', audience_analysis: '', contents: ['PDF'], chapters: [], price_range: { min_twd: 1, max_twd: 2, rationale: '' }, differentiators: [], tasks: [], assumptions: ['假設A'] },
        priceTwd: 890, permalink: 'http://localhost:8080/product/x/',
        sections: [{ heading: '第一章', body_md: '**重點**內容' }],
      },
      COPY_KINDS[0]!,
    );
    assert.match(req.prompt, /絕對不要捏造/);
    assert.match(req.prompt, /NT\$890/);
    assert.match(req.prompt, /商品連結：http:\/\/localhost:8080\/product\/x\//);
    assert.match(req.prompt, /假設A/);
    assert.doesNotMatch(req.prompt, /\*\*重點\*\*/); // 節錄去掉 Markdown
    assert.throws(() => validateCopy({ text: '  ', notes: [] }), /空的/);
    assert.deepEqual(validateCopy({ text: ' 文案 ', notes: ['a', ''] }), { text: '文案', notes: ['a'] });
  });
});

describe('行銷文案與營運儀表板（PostgreSQL）', { skip: url ? false : '未設定 TEST_DATABASE_URL' }, () => {
  let db: Db;
  let ai: MockAiClient;
  const filesDir = mkdtempSync(path.join(tmpdir(), 'aidpf-p4-'));
  const deps = () => ({ db, ai, converterUrl: 'http://unused', filesDir });
  const drain = async () => {
    while (await processNext(db, { marketing: createMarketingHandler(deps()) })) {
      /* keep going */
    }
  };

  async function product(status: string) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO products (title, status, target_price_twd, price_twd, wc_permalink) VALUES ('客戶追蹤工具包', $1, 890, 890, 'http://localhost:8080/product/p1/') RETURNING id`,
      [status],
    );
    const id = rows[0]!.id;
    const plan = {
      positioning: '幫業務員不漏掉客戶', audience_analysis: '', contents: ['PDF'], chapters: [{ heading: '開始前', brief: '' }],
      price_range: { min_twd: 690, max_twd: 990, rationale: '' }, differentiators: [], tasks: [], assumptions: [],
    };
    await db.query(`INSERT INTO plans (product_id, version, content, source, approved_at, approved_by) VALUES ($1, 1, $2, 'ai', now(), 'admin')`, [id, JSON.stringify(plan)]);
    await db.query(`INSERT INTO sections (product_id, position, heading, body_md, revision) VALUES ($1, 1, '開始前', '內容', 1)`, [id]);
    return id;
  }

  before(async () => {
    db = createPool(url!);
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(db);
  });
  after(async () => {
    await db?.end();
  });
  beforeEach(() => {
    ai = new MockAiClient();
  });

  it('未上架的商品不能產生文案；沒有金鑰時提示設定', async () => {
    const id = await product('ready');
    await assert.rejects(requestCopy(deps(), id, 'intro', 'admin'), /已上架/);
    await assert.rejects(requestCopy({ ...deps(), ai: null }, id, 'intro', 'admin'), /ANTHROPIC_API_KEY/);
    await assert.rejects(requestCopy(deps(), id, 'tiktok', 'admin'), /沒有這種文案/);
  });

  it('完整流程：產生全部 → 待審核不能當可用 → 審核 → 修改產生新版並回到待審核', async () => {
    const id = await product('published');
    assert.equal(await requestMissingCopies(deps(), id, 'admin'), 6);
    await assert.rejects(requestCopy(deps(), id, 'intro', 'admin'), /生成中/); // 不重複排
    await assert.rejects(approveCopy(db, id, 'intro', 'admin'), /沒有內容|重新生成/);
    await drain();

    let copies = await listCopies(db, id);
    assert.ok(copies.every((c) => c.body && c.status === 'draft' && c.revision === 1));
    const calls = await db.query(`SELECT purpose, prompt_version FROM ai_calls WHERE product_id = $1`, [id]);
    assert.equal(calls.rowCount, 6);
    assert.ok(calls.rows.every((r) => r.purpose === 'marketing' && r.prompt_version === MARKETING_PROMPT_VERSION));
    await assert.rejects(requestMissingCopies(deps(), id, 'admin'), /都已產生/);

    await approveCopy(db, id, 'facebook', 'admin');
    await assert.rejects(approveCopy(db, id, 'facebook', 'admin'), /已經是/);
    assert.equal((await listCopies(db, id)).find((c) => c.kind === 'facebook')!.status, 'approved');

    await assert.rejects(editCopy(db, id, 'facebook', '   ', 'admin'), /空白/);
    await editCopy(db, id, 'facebook', '手動修改後的貼文', 'admin');
    copies = await listCopies(db, id);
    const fb = copies.find((c) => c.kind === 'facebook')!;
    assert.equal(fb.status, 'draft');
    assert.equal(fb.revision, 2);
    const revs = await copyRevisions(db, id, 'facebook');
    assert.deepEqual(revs.map((r) => r.source), ['edit', 'ai']);

    // 只重新生成一種，其他不受影響
    await requestCopy(deps(), id, 'email', 'admin');
    await drain();
    copies = await listCopies(db, id);
    assert.equal(copies.find((c) => c.kind === 'email')!.revision, 2);
    assert.equal(copies.find((c) => c.kind === 'intro')!.revision, 1);
  });

  it('AI 暫時失敗會重試並記錄失敗；下架後的任務不執行', async () => {
    const id = await product('published');
    ai.failNext.push(new JobError('Claude API 暫時無法服務（529），稍後會自動重試', true));
    await requestCopy(deps(), id, 'short', 'admin');
    await drain();
    const job = await db.query<{ status: string; attempts: number }>(`SELECT status, attempts FROM jobs WHERE product_id = $1 AND kind = 'marketing'`, [id]);
    assert.equal(job.rows[0]!.status, 'queued');
    assert.equal(job.rows[0]!.attempts, 1);
    const failed = await db.query(`SELECT 1 FROM ai_calls WHERE product_id = $1 AND NOT ok`, [id]);
    assert.equal(failed.rowCount, 1);

    await db.query(`UPDATE jobs SET run_after = now() WHERE product_id = $1`, [id]);
    await db.query(`UPDATE products SET status = 'approved' WHERE id = $1`, [id]);
    await drain();
    assert.equal((await listCopies(db, id)).find((c) => c.kind === 'short')!.body, null);
  });

  it('估算參數：驗證範圍、儲存後讀回', async () => {
    assert.equal((await getEstimateSettings(db)).isDefault, true);
    await assert.rejects(saveEstimateSettings(db, { feePercent: '50', feeFixedTwd: '0', usdTwd: '32' }, 'admin'), /手續費率/);
    await saveEstimateSettings(db, { feePercent: '2.5', feeFixedTwd: '3', usdTwd: '31.5' }, 'admin');
    const s = await getEstimateSettings(db);
    assert.deepEqual([s.feePercent, s.feeFixedTwd, s.usdTwd, s.isDefault], [2.5, 3, 31.5, false]);
  });

  describe('網頁', () => {
    let app: FastifyInstance;
    let cookie = '';
    let ordersMode: 'ok' | 'error' | 'empty' = 'ok';
    const keyFile = path.join(filesDir, 'wp', 'wc-api.php');
    const fakeFetch: typeof fetch = async (input) => {
      const u = new URL(String(input));
      const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
      if (u.pathname.endsWith('/orders')) {
        if (ordersMode === 'error') return json(500, { code: 'internal_server_error', message: '資料庫錯誤' });
        if (ordersMode === 'empty') return json(200, []);
        return json(200, [order({ id: 41, total: '890.00' }), order({ id: 42, status: 'on-hold' })]);
      }
      return json(200, []);
    };
    const config: Config = {
      port: 0, databaseUrl: url ?? '', adminUsername: 'admin', adminPassword: 'integration-test-pw', sessionSecret: 's'.repeat(40),
      wordpressUrl: 'http://wp.test', converterUrl: 'http://unused', secureCookies: false, anthropicApiKey: '', aiModel: 'mock', aiMock: true,
      filesDir, wcKeyFile: keyFile, wcFilesDir: path.join(filesDir, 'wcfiles'),
    };
    const get = (u: string) => app.inject({ url: u, headers: { cookie } });
    const post = (u: string, body = '') =>
      app.inject({ method: 'POST', url: u, payload: body, headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' } });

    before(async () => {
      mkdirSync(path.dirname(keyFile), { recursive: true });
      writeFileSync(keyFile, `<?php exit; ?>\n${JSON.stringify({ consumer_key: 'ck_x', consumer_secret: 'cs_x', store_url: 'http://localhost:8080', files_url: 'http://localhost:8080/f/' })}\n`);
      app = await buildApp({ config, db, ai: new MockAiClient(), fetchImpl: fakeFetch, logger: false, checks: [] });
      const login = await app.inject({
        method: 'POST', url: '/login', payload: 'username=admin&password=integration-test-pw',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      cookie = String(login.headers['set-cookie']).split(';')[0]!;
    });
    after(() => app.close());

    it('商品頁：只有「可用」的文案有複製按鈕', async () => {
      const id = await product('published');
      await requestMissingCopies(deps(), id, 'admin');
      await drain();
      await approveCopy(db, id, 'intro', 'admin');
      const res = await get(`/products/${id}`);
      assert.equal(res.statusCode, 200);
      assert.match(res.body, /第 6 步：行銷文案/);
      assert.equal((res.body.match(/data-copy=/g) ?? []).length, 1);
      assert.match(res.body, /data-copy="copy-intro"/);
      assert.match(res.body, /可用 1／6/);

      const edit = await post(`/products/${id}/marketing/intro/edit`, 'body=%E6%96%B0%E7%89%88');
      assert.equal(edit.statusCode, 302);
      assert.equal((await listCopies(db, id)).find((c) => c.kind === 'intro')!.status, 'draft');
      assert.equal((await get(`/products/${id}`)).body.match(/data-copy=/g), null);
      assert.equal((await get('/ui.js')).statusCode, 200); // 複製按鈕的腳本不需登入
    });

    it('儀表板：真實訂單金額、真實／估算分開標示', async () => {
      ordersMode = 'ok';
      const res = await get('/operations');
      assert.equal(res.statusCode, 200);
      assert.match(res.body, /營運儀表板/);
      assert.match(res.body, /真實數據/);
      assert.match(res.body, /估算/);
      assert.match(res.body, /1 筆/); // 已完成訂單
      assert.match(res.body, /全部訂單 2 筆/);
      assert.match(res.body, /NT\$890/);
      assert.match(res.body, /估算毛利/);
    });

    it('儀表板：訂單讀取失敗時顯示錯誤，不顯示 0', async () => {
      ordersMode = 'error';
      const res = await get('/operations');
      assert.equal(res.statusCode, 200);
      assert.match(res.body, /無法讀取訂單/);
      assert.match(res.body, /資料庫錯誤|500/);
      const sales = res.body.slice(res.body.indexOf('銷售（'), res.body.indexOf('AI 成本'));
      assert.doesNotMatch(sales, /NT\$/); // 銷售區不會出現任何金額（包括 0）
      assert.match(res.body, /訂單讀取失敗，無法估算/);
    });

    it('儀表板：沒有訂單顯示空狀態；估算參數表單會驗證', async () => {
      ordersMode = 'empty';
      assert.match((await get('/operations?period=month')).body, /這段期間沒有任何訂單/);
      const bad = await post('/operations/settings', 'fee_percent=abc&fee_fixed=0&usd_twd=32');
      assert.equal(bad.statusCode, 302);
      const page = await app.inject({ url: '/operations', headers: { cookie: [cookie, String(bad.headers['set-cookie']).split(';')[0]].join('; ') } });
      assert.match(page.body, /手續費率請填/);
    });

    it('讀取訂單：沒有商店金鑰時回傳錯誤', async () => {
      const r = await loadOrders({ db, wcKeyFile: path.join(filesDir, 'none.php'), wcFilesDir: '', wordpressUrl: 'http://x', filesDir }, {});
      assert.ok(!r.ok && /商店連線/.test(r.error));
    });
  });
});
