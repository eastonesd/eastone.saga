/**
 * Phase 3 商店上架測試：真實 PostgreSQL ＋ 模擬 WooCommerce（OAuth 簽章以 WooCommerce 的 PHP 算法驗證）。
 * 需要 TEST_DATABASE_URL 與 php 指令。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createPool, migrate, type Db } from '../src/db.js';
import { productDescription, publishToStore, skuFor, syncStoreDraft, unpublishFromStore, type StoreDeps } from '../src/store.js';
import { StudioError } from '../src/studio.js';
import { loadWcCredentials, oauthQuery } from '../src/woocommerce.js';

const url = process.env.TEST_DATABASE_URL;
let hasPhp = true;
try {
  execFileSync('php', ['-v'], { stdio: 'ignore' });
} catch {
  hasPhp = false;
}
const VERIFY = path.join(import.meta.dirname, 'wc_oauth_verify.php');
const STORE_URL = 'http://localhost:8080';
const SECRET = 'cs_testsecret';

describe('OAuth 簽章', { skip: hasPhp ? false : '沒有 php' }, () => {
  it('與 WooCommerce 的驗證算法一致；錯誤密鑰、改過的路徑都驗證失敗', () => {
    const creds = { consumer_key: 'ck_test', consumer_secret: SECRET, store_url: STORE_URL };
    const qs = new URLSearchParams(oauthQuery('GET', creds, '/wp-json/wc/v3/products', { sku: 'aidpf-abc', status: 'any' })).toString();
    const verify = (method: string, p: string, secret: string) =>
      execFileSync('php', [VERIFY, method, STORE_URL, p, secret, qs]).toString();
    assert.equal(verify('GET', '/wp-json/wc/v3/products', SECRET), 'ok');
    assert.equal(verify('GET', '/wp-json/wc/v3/products', 'cs_wrong'), 'bad');
    assert.equal(verify('POST', '/wp-json/wc/v3/products', SECRET), 'bad');
    assert.equal(verify('GET', '/wp-json/wc/v3/orders', SECRET), 'bad');
  });
});

describe('商店上架（PostgreSQL ＋ 模擬 WooCommerce）', { skip: url && hasPhp ? false : '未設定 TEST_DATABASE_URL 或沒有 php' }, () => {
  let db: Db;
  let wcServer: Server;
  let deps: StoreDeps;
  const root = mkdtempSync(path.join(tmpdir(), 'aidpf-store-'));
  const filesDir = path.join(root, 'files');
  const wcFilesDir = path.join(root, 'wp', 'woocommerce_uploads', 'aidpf');
  const keyFile = path.join(root, 'wp', 'wc-api.php');

  // 模擬的 WooCommerce 商品資料庫
  let products: Map<number, Record<string, any>>;
  let nextId: number;
  let calls: string[];

  before(async () => {
    db = createPool(url!);
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(db);

    wcServer = createServer(async (req, res) => {
      const u = new URL(req.url!, 'http://x');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      // 以 WooCommerce 的算法驗證簽章（簽章基底用 home_url，而非請求的主機）
      const ok = execFileSync('php', [VERIFY, req.method!, STORE_URL, u.pathname, SECRET, u.search.slice(1)]).toString();
      if (ok !== 'ok') return send(401, { code: 'woocommerce_rest_authentication_error', message: 'Invalid signature' });
      calls.push(`${req.method} ${u.pathname}`);

      const m = /^\/wp-json\/wc\/v3\/products(?:\/(\d+))?$/.exec(u.pathname);
      if (!m) return send(404, { code: 'rest_no_route', message: 'No route' });
      const id = m[1] ? Number(m[1]) : null;
      const view = (p: Record<string, any>) => ({ ...p, permalink: `${STORE_URL}/product/p${p.id}/` });

      if (req.method === 'GET' && id === null) {
        const sku = u.searchParams.get('sku');
        return send(200, [...products.values()].filter((p) => !sku || p.sku === sku).map(view));
      }
      if (req.method === 'GET' && id !== null) {
        const p = products.get(id);
        return p ? send(200, view(p)) : send(404, { code: 'woocommerce_rest_product_invalid_id', message: '無效的 ID。' });
      }
      if (req.method === 'POST' && id === null) {
        if ([...products.values()].some((p) => p.sku === body.sku)) {
          return send(400, { code: 'product_invalid_sku', message: '無效或重複的 SKU。' });
        }
        const p = { ...body, id: nextId++ };
        products.set(p.id, p);
        return send(201, view(p));
      }
      if (req.method === 'PUT' && id !== null) {
        const p = products.get(id);
        if (!p) return send(404, { code: 'woocommerce_rest_product_invalid_id', message: '無效的 ID。' });
        Object.assign(p, body);
        return send(200, view(p));
      }
      return send(405, { message: 'method not allowed' });
    });
    await new Promise<void>((r) => wcServer.listen(0, '127.0.0.1', () => r()));
    const addr = wcServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    mkdirSync(path.dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, `<?php exit; ?>\n${JSON.stringify({
      consumer_key: 'ck_testkey', consumer_secret: SECRET, store_url: STORE_URL,
      files_url: `${STORE_URL}/wp-content/uploads/woocommerce_uploads/aidpf/`,
    })}\n`);
    deps = { db, wcKeyFile: keyFile, wcFilesDir, wordpressUrl: `http://127.0.0.1:${port}`, filesDir };
  });

  after(async () => {
    wcServer?.close();
    await db?.end();
  });

  beforeEach(() => {
    products = new Map();
    nextId = 100;
    calls = [];
  });

  /** 建立一件「檔案完成」的商品（含核准企劃與 PDF） */
  async function readyProduct(title = '業務員客戶追蹤工具包') {
    const { rows } = await db.query<{ id: string }>(`INSERT INTO products (title, status, target_price_twd) VALUES ($1, 'ready', 890) RETURNING id`, [title]);
    const id = rows[0]!.id;
    const plan = {
      positioning: '<b>幫業務員</b>不再漏掉該跟進的客戶', audience_analysis: '', contents: ['操作指南 PDF'],
      chapters: [{ heading: '開始前', brief: '' }, { heading: '設定試算表', brief: '' }],
      price_range: { min_twd: 690, max_twd: 990, rationale: '' }, differentiators: [], tasks: [], assumptions: [],
    };
    await db.query(`INSERT INTO plans (product_id, version, content, source, approved_at, approved_by) VALUES ($1, 1, $2, 'ai', now(), 'admin')`, [id, JSON.stringify(plan)]);
    const pdf = Buffer.from(`%PDF-1.7 test ${id}`);
    const rel = `products/${id}/a.pdf`;
    mkdirSync(path.join(filesDir, 'products', id), { recursive: true });
    writeFileSync(path.join(filesDir, rel), pdf);
    const sha = createHash('sha256').update(pdf).digest('hex');
    await db.query(`INSERT INTO files (product_id, kind, filename, storage_path, bytes, sha256) VALUES ($1, 'pdf', $2, $3, $4, $5)`, [id, `${title}.pdf`, rel, pdf.length, sha]);
    return { id, sha };
  }

  it('讀取 setup.sh 寫的金鑰檔；格式不對時視為未設定', async () => {
    assert.equal((await loadWcCredentials(keyFile))?.consumer_key, 'ck_testkey');
    const bad = path.join(root, 'bad.php');
    writeFileSync(bad, '<?php exit; ?>\n{"consumer_key":"x"}\n');
    assert.equal(await loadWcCredentials(bad), null);
    assert.equal(await loadWcCredentials(path.join(root, 'missing.php')), null);
  });

  it('建立草稿：數位商品、只放草稿、PDF 放進受保護資料夾', async () => {
    const { id, sha } = await readyProduct();
    await syncStoreDraft(deps, id, { priceTwd: 890, blurb: '一眼看出本週該聯絡誰' }, 'admin');

    assert.equal(products.size, 1);
    const p = [...products.values()][0]!;
    assert.equal(p.status, 'draft');
    assert.equal(p.virtual, true);
    assert.equal(p.downloadable, true);
    assert.equal(p.regular_price, '890');
    assert.equal(p.sku, skuFor(id));
    assert.match(p.description, /&lt;b&gt;幫業務員&lt;\/b&gt;/); // 企劃內容經過跳脫
    const file = path.join(wcFilesDir, `${id.slice(0, 8)}-${sha.slice(0, 16)}.pdf`);
    assert.equal(p.downloads[0].file, `${STORE_URL}/wp-content/uploads/woocommerce_uploads/aidpf/${path.basename(file)}`);
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), sha);
    assert.equal(statSync(file).mode & 0o777, 0o644);

    const row = (await db.query('SELECT status, wc_product_id, wc_status, price_twd FROM products WHERE id = $1', [id])).rows[0];
    assert.deepEqual(row, { status: 'ready', wc_product_id: 100, wc_status: 'draft', price_twd: 890 });
  });

  it('重複同步只更新，不會產生第二件商品；資料庫遺失編號時用 SKU 找回', async () => {
    const { id } = await readyProduct();
    await syncStoreDraft(deps, id, { priceTwd: 890, blurb: 'a' }, 'admin');
    await syncStoreDraft(deps, id, { priceTwd: 990, blurb: 'b' }, 'admin');
    assert.equal(products.size, 1);
    assert.equal(products.get(100)!.regular_price, '990');

    await db.query('UPDATE products SET wc_product_id = NULL WHERE id = $1', [id]);
    await syncStoreDraft(deps, id, { priceTwd: 1090, blurb: 'c' }, 'admin');
    assert.equal(products.size, 1);
    assert.equal(products.get(100)!.regular_price, '1090');
  });

  it('商品在 WordPress 被刪掉後，重新建立草稿', async () => {
    const { id } = await readyProduct();
    await syncStoreDraft(deps, id, { priceTwd: 890, blurb: 'a' }, 'admin');
    products.clear();
    await syncStoreDraft(deps, id, { priceTwd: 890, blurb: 'a' }, 'admin');
    assert.equal(products.size, 1);
    assert.equal((await db.query('SELECT wc_product_id FROM products WHERE id = $1', [id])).rows[0].wc_product_id, 101);
  });

  it('上架、下架只能依狀態進行', async () => {
    const { id } = await readyProduct();
    await assert.rejects(publishToStore(deps, id, 'admin'), /先建立商店草稿/);
    await syncStoreDraft(deps, id, { priceTwd: 890, blurb: 'a' }, 'admin');

    await publishToStore(deps, id, 'admin');
    assert.equal(products.get(100)!.status, 'publish');
    assert.equal((await db.query('SELECT status FROM products WHERE id = $1', [id])).rows[0].status, 'published');
    await assert.rejects(publishToStore(deps, id, 'admin'), /尚未上架/);

    // 已上架商品更新內容後維持上架，不會被改回草稿
    await syncStoreDraft(deps, id, { priceTwd: 950, blurb: 'b' }, 'admin');
    assert.equal(products.get(100)!.status, 'publish');

    await unpublishFromStore(deps, id, 'admin');
    assert.equal(products.get(100)!.status, 'draft');
    assert.equal((await db.query('SELECT status FROM products WHERE id = $1', [id])).rows[0].status, 'ready');
    await assert.rejects(unpublishFromStore(deps, id, 'admin'), /已上架/);

    const actions = (await db.query(`SELECT action FROM audit_log WHERE target = $1 ORDER BY id`, [id])).rows.map((r) => r.action);
    assert.deepEqual(actions, ['store_sync', 'store_publish', 'store_sync', 'store_unpublish']);
  });

  it('錯誤輸入與異常狀況都有清楚訊息', async () => {
    const { id } = await readyProduct();
    await assert.rejects(syncStoreDraft(deps, id, { priceTwd: 0, blurb: 'a' }, 'admin'), /1 以上的整數/);
    await assert.rejects(syncStoreDraft(deps, id, { priceTwd: 12.5, blurb: 'a' }, 'admin'), /1 以上的整數/);
    await assert.rejects(syncStoreDraft(deps, id, { priceTwd: 890, blurb: '  ' }, 'admin'), /商品簡介/);

    const { rows } = await db.query<{ id: string }>(`INSERT INTO products (title, status) VALUES ('草稿商品', 'draft') RETURNING id`);
    await assert.rejects(syncStoreDraft(deps, rows[0]!.id, { priceTwd: 890, blurb: 'a' }, 'admin'), /已完成 PDF/);

    await assert.rejects(syncStoreDraft({ ...deps, wcKeyFile: path.join(root, 'none.php') }, id, { priceTwd: 890, blurb: 'a' }, 'admin'), /START\.bat/);

    // 金鑰錯誤 → 401 → 中文說明
    const wrongKey = path.join(root, 'wrong.php');
    writeFileSync(wrongKey, `<?php exit; ?>\n${JSON.stringify({ consumer_key: 'ck_x', consumer_secret: 'cs_wrong', store_url: STORE_URL, files_url: `${STORE_URL}/x/` })}\n`);
    await assert.rejects(syncStoreDraft({ ...deps, wcKeyFile: wrongKey }, id, { priceTwd: 890, blurb: 'a' }, 'admin'), (err: unknown) => {
      assert.ok(err instanceof StudioError);
      assert.match(err.message, /驗證失敗/);
      return true;
    });
    assert.equal(products.size, 0);
  });

  it('商品說明只使用核准企劃的內容並跳脫 HTML', () => {
    const html = productDescription({
      positioning: '<script>x</script>', audience_analysis: '', contents: [], chapters: [{ heading: 'A&B', brief: '' }],
      price_range: { min_twd: 0, max_twd: 0, rationale: '' }, differentiators: [], tasks: [], assumptions: [],
    });
    assert.ok(!html.includes('<script>'));
    assert.match(html, /A&amp;B/);
  });
});
