/**
 * Phase 2 端對端測試：真實 PostgreSQL ＋ 模擬 AI ＋（有瀏覽器時）真實 PDF 轉檔。
 * 需要 TEST_DATABASE_URL；設定 CHROMIUM_PATH 時會啟動真正的轉檔服務。
 * 注意：會清空該資料庫的 public schema。
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { MockAiClient, estimateCostUsd } from '../src/ai.js';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { JobError, backoffSeconds, enqueue, processNext } from '../src/jobs.js';
import { validatePlan } from '../src/prompts.js';
import {
  StudioError, approveContent, approvePlan, createJobHandlers, createProduct, editPlan, editSection,
  getProduct, listSections, regenerateSection, rejectReview, requestPlan, submitForReview,
} from '../src/studio.js';

describe('成本估算與企劃驗證', () => {
  it('依牌價估算成本；模擬為 0；未知模型為 null', () => {
    assert.equal(estimateCostUsd('claude-sonnet-5-5', 1_000_000, 100_000), 2 + 1);
    assert.equal(estimateCostUsd('claude-haiku-5-5', 200_000, 0), 0.1);
    assert.equal(estimateCostUsd('claude-sonnet-5-5', 5000, 5000, true), 0);
    assert.equal(estimateCostUsd('unknown-model', 1, 1), null);
  });

  it('退避時間逐次拉長', () => {
    assert.deepEqual([1, 2, 3].map(backoffSeconds), [5, 20, 80]);
  });

  it('拒絕殘缺的企劃', () => {
    assert.throws(() => validatePlan({ positioning: 'x', chapters: [] }), /缺少章節大綱/);
    assert.throws(() => validatePlan({ chapters: [{ heading: 'a' }] }), /缺少商品定位/);
    assert.equal(validatePlan({ positioning: ' 定位 ', chapters: [{ heading: ' A ', brief: 'b' }] }).chapters[0]!.heading, 'A');
  });
});

const url = process.env.TEST_DATABASE_URL;
const chromium = process.env.CHROMIUM_PATH;

describe('商品生產流程（PostgreSQL）', { skip: url ? false : '未設定 TEST_DATABASE_URL' }, () => {
  let db: Db;
  let ai: MockAiClient;
  let converter: Server | null = null;
  let converterUrl = 'http://127.0.0.1:1';
  const filesDir = mkdtempSync(path.join(tmpdir(), 'aidpf-files-'));
  const deps = () => ({ db, ai, converterUrl, filesDir });
  const handlers = () => createJobHandlers(deps());
  /** 一直處理到佇列中沒有立即可執行的任務 */
  const drain = async () => {
    while (await processNext(db, handlers())) {
      /* keep going */
    }
  };
  const brief = {
    title: '客戶追蹤工具包', audience: '保險業務員', product_type: '試算表＋PDF', pain_points: '忘記跟進',
    problem: '整理待跟進客戶', language: 'zh-TW', target_price_twd: 890, reference_notes: '', special_requests: '',
  };

  before(async () => {
    db = createPool(url!);
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(db);
    if (chromium) {
      // @ts-expect-error 轉檔服務是純 JS 模組
      const { createConverterServer } = await import('../../converter/server.mjs');
      converter = createConverterServer() as Server;
      await new Promise<void>((r) => converter!.listen(0, '127.0.0.1', () => r()));
      const addr = converter.address();
      converterUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    }
  });

  after(async () => {
    converter?.close();
    await db?.end();
  });

  beforeEach(() => {
    ai = new MockAiClient();
  });

  it('沒有 API 金鑰時無法產生企劃，並提示設定方式', async () => {
    const id = await createProduct(db, brief, 'admin');
    await assert.rejects(requestPlan({ ...deps(), ai: null }, id, 'admin'), /ANTHROPIC_API_KEY/);
    assert.equal((await getProduct(db, id))!.status, 'idea');
  });

  it('完整流程：企劃 → 核准 → 逐章生成 → 審核 → PDF', async () => {
    const id = await createProduct(db, brief, 'admin');

    // 連點兩次只會排一個任務
    await requestPlan(deps(), id, 'admin');
    await assert.rejects(requestPlan(deps(), id, 'admin'), /生成中/);
    await drain();
    assert.equal(ai.calls, 1);
    assert.equal((await getProduct(db, id))!.status, 'planning');

    // 未核准的企劃不能送審、不能改章節
    await assert.rejects(submitForReview(db, id, 'admin'), StudioError);

    // 人工修改企劃 → 新版本；核准的是最新版本
    await editPlan(db, id, { positioning: '修改後的定位', chaptersText: '第一章｜說明一\n第二章\n第三章｜說明三' }, 'admin');
    const versions = await db.query('SELECT version, source FROM plans WHERE product_id = $1 ORDER BY version', [id]);
    assert.deepEqual(versions.rows.map((r) => r.source), ['ai', 'edit']);

    await approvePlan(deps(), id, 'admin');
    assert.equal((await getProduct(db, id))!.status, 'draft');
    await assert.rejects(editPlan(db, id, { positioning: 'x', chaptersText: 'y' }, 'admin'), /尚未核准/);
    await assert.rejects(approvePlan(deps(), id, 'admin'), /無法核准/);

    let sections = await listSections(db, id);
    assert.deepEqual(sections.map((s) => s.heading), ['第一章', '第二章', '第三章']);
    await drain();
    assert.equal(ai.calls, 4); // 1 企劃 + 3 章
    sections = await listSections(db, id);
    assert.ok(sections.every((s) => s.body_md?.includes('模擬內容')));

    // 只重新生成第 2 章：只多一次 AI 呼叫，其他章節版本不變
    const [s1, s2] = sections;
    await regenerateSection(deps(), id, s2!.id, 'admin');
    await assert.rejects(regenerateSection(deps(), id, s2!.id, 'admin'), /生成中/);
    await drain();
    assert.equal(ai.calls, 5);
    const after2 = await listSections(db, id);
    assert.equal(after2[0]!.revision, s1!.revision);
    assert.equal(after2[1]!.revision, s2!.revision + 1);

    // 手動修改保留版本紀錄
    await editSection(db, id, s1!.id, '我自己改寫的內容', 'admin');
    const revs = await db.query('SELECT revision, source FROM section_revisions WHERE section_id = $1 ORDER BY revision', [s1!.id]);
    assert.deepEqual(revs.rows.map((r) => r.source), ['ai', 'edit']);

    // 送審後內容鎖定，不能再改
    await submitForReview(db, id, 'admin');
    await assert.rejects(editSection(db, id, s1!.id, 'x', 'admin'), /草稿/);
    await assert.rejects(regenerateSection(deps(), id, s1!.id, 'admin'), /草稿/);

    // 退回 → 草稿 → 再送審 → 核准
    await rejectReview(db, id, 'admin', '第一章太短');
    assert.equal((await getProduct(db, id))!.status, 'draft');
    await submitForReview(db, id, 'admin');
    await approveContent(db, id, 'admin');
    await assert.rejects(approveContent(db, id, 'admin'), /待審核/);
    assert.equal((await getProduct(db, id))!.status, 'approved');

    if (chromium) {
      await drain();
      assert.equal((await getProduct(db, id))!.status, 'ready');
      const files = await db.query('SELECT bytes, filename FROM files WHERE product_id = $1', [id]);
      assert.equal(files.rowCount, 1);
      assert.equal(files.rows[0].filename, '客戶追蹤工具包.pdf');
      assert.ok(files.rows[0].bytes > 10_000);
    }

    // AI 呼叫都有紀錄，且標示為模擬、成本 0
    const calls = await db.query('SELECT mock, cost_usd, prompt_version FROM ai_calls WHERE product_id = $1', [id]);
    assert.equal(calls.rowCount, 5);
    assert.ok(calls.rows.every((c) => c.mock && Number(c.cost_usd) === 0));
  });

  it('API 暫時失敗會重試並記錄；金鑰錯誤直接失敗不重試', async () => {
    const id = await createProduct(db, brief, 'admin');
    ai.failNext = [new JobError('Claude API 暫時無法服務（529）', true)];
    await requestPlan(deps(), id, 'admin');
    await drain(); // 第一次失敗，排到 5 秒後重試
    let job = (await db.query(`SELECT status, attempts, last_error FROM jobs WHERE product_id = $1`, [id])).rows[0];
    assert.equal(job.status, 'queued');
    assert.equal(job.attempts, 1);
    assert.match(job.last_error, /529/);

    await db.query(`UPDATE jobs SET run_after = now() WHERE product_id = $1`, [id]);
    await drain();
    job = (await db.query(`SELECT status, attempts FROM jobs WHERE product_id = $1`, [id])).rows[0];
    assert.equal(job.status, 'succeeded');
    const calls = await db.query('SELECT ok FROM ai_calls WHERE product_id = $1 ORDER BY id', [id]);
    assert.deepEqual(calls.rows.map((c) => c.ok), [false, true]);

    // 不可重試的錯誤
    const id2 = await createProduct(db, brief, 'admin');
    ai.failNext = [new JobError('Claude API 金鑰無效', false)];
    await requestPlan(deps(), id2, 'admin');
    await drain();
    job = (await db.query(`SELECT status, attempts FROM jobs WHERE product_id = $1`, [id2])).rows[0];
    assert.equal(job.status, 'failed');
    assert.equal(job.attempts, 1);
    // 失敗後可以重新嘗試
    await requestPlan(deps(), id2, 'admin');
    await drain();
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM plans WHERE product_id = $1`, [id2])).rows[0].n, 1);
  });

  it('同一個任務鍵在進行中時不會重複建立', async () => {
    const id = await createProduct(db, brief, 'admin');
    const a = await enqueue(db, { productId: id, kind: 'render', dedupeKey: `render:${id}` });
    const b = await enqueue(db, { productId: id, kind: 'render', dedupeKey: `render:${id}` });
    assert.ok(a);
    assert.equal(b, null);
  });

  describe('網頁操作', () => {
    let app: FastifyInstance;
    let cookie = '';
    const config: Config = {
      port: 0, databaseUrl: url ?? '', adminUsername: 'admin', adminPassword: 'integration-test-pw',
      sessionSecret: 's'.repeat(40), wordpressUrl: 'http://unused', converterUrl: 'http://unused', secureCookies: false,
      anthropicApiKey: '', aiModel: 'mock', aiMock: true, filesDir,
    };
    const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
    const post = (u: string, body = '') =>
      app.inject({ method: 'POST', url: u, payload: body, headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' } });

    before(async () => {
      app = await buildApp({ config: { ...config, converterUrl }, db, ai: new MockAiClient(), logger: false, checks: [] });
      const login = await app.inject({ method: 'POST', url: '/login', payload: form({ username: 'admin', password: config.adminPassword }),
        headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      cookie = String(login.headers['set-cookie']).split(';')[0]!;
    });
    after(() => app.close());

    /** 像瀏覽器一樣跟隨重新導向，並帶上回應設定的 flash cookie */
    const follow = (res: Awaited<ReturnType<typeof post>>) => {
      const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
      const flash = setCookie.map((c) => c.split(';')[0]!).filter((c) => c.startsWith('aidpf_flash='));
      return app.inject({ url: String(res.headers.location), headers: { cookie: [cookie, ...flash].join('; ') } });
    };

    it('建立商品、顯示模擬模式警示、阻擋錯誤輸入', async () => {
      const bad = await post('/products', form({ title: 'x', target_price_twd: '-5' }));
      assert.equal(bad.statusCode, 400);
      assert.match(bad.body, /0 以上的整數/);

      const res = await post('/products', form({ title: '<i>工具包</i>', audience: '業務員', target_price_twd: '890' }));
      assert.equal(res.statusCode, 302);
      const page = await follow(res);
      assert.match(page.body, /模擬模式/);
      assert.match(page.body, /&lt;i&gt;工具包&lt;\/i&gt;/);
      assert.match(page.body, /已建立商品/); // flash 訊息
      assert.match(page.body, /產生 AI 企劃/);
    });

    it('不合法的狀態操作會顯示錯誤，不會改變資料', async () => {
      const res = await post('/products', form({ title: '狀態測試' }));
      const pid = String(res.headers.location).split('/').pop()!;
      const r = await post(`/products/${pid}/approve`);
      assert.equal(r.statusCode, 302);
      const page = await follow(r);
      assert.match(page.body, /只有「待審核」的商品可以核准/);
      assert.equal((await getProduct(db, pid))!.status, 'idea');
    });

    it('未登入不能下載檔案；猜測檔案編號會 404', async () => {
      const res = await post('/products', form({ title: '下載測試' }));
      const pid = String(res.headers.location).split('/').pop()!;
      const noLogin = await app.inject({ url: `/products/${pid}/files/1` });
      assert.equal(noLogin.statusCode, 302);
      const guess = await app.inject({ url: `/products/${pid}/files/999999`, headers: { cookie } });
      assert.equal(guess.statusCode, 404);
      const traversal = await app.inject({ url: `/products/${pid}/files/..%2F..%2Fetc%2Fpasswd`, headers: { cookie } });
      assert.equal(traversal.statusCode, 404);
    });
  });
});
