import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  StudioError,
  type StudioDeps,
  approveContent,
  approvePlan,
  assembleMarkdown,
  createProduct,
  editPlan,
  editSection,
  getProduct,
  latestPlan,
  listSections,
  regenerateSection,
  rejectReview,
  requestPlan,
  retryRender,
  submitForReview,
} from './studio.js';
import { type StoreDeps, publishToStore, storeState, syncStoreDraft, unpublishFromStore } from './store.js';
import { type AiMode, newProductPage, previewPage, productDetailPage, sectionEditPage } from './studioViews.js';
import { approveCopy, copyRevisions, editCopy, listCopies, requestCopy, requestMissingCopies } from './marketing.js';
import { copyKind } from './marketingPrompts.js';
import { copyEditPage } from './marketingViews.js';

const FLASH_COOKIE = 'aidpf_flash';
type Params = { id: string; sid?: string; fid?: string; kind?: string };
type Body = Record<string, string | undefined>;

export const html = (reply: FastifyReply, body: string, status = 200) => reply.code(status).type('text/html; charset=utf-8').send(body);

export function setFlash(reply: FastifyReply, kind: 'ok' | 'down', text: string) {
  reply.setCookie(FLASH_COOKIE, encodeURIComponent(JSON.stringify({ kind, text })), {
    path: '/', httpOnly: true, sameSite: 'strict', maxAge: 60,
  });
}

export function takeFlash(req: FastifyRequest, reply: FastifyReply): { kind: 'ok' | 'down'; text: string } | undefined {
  const raw = req.cookies[FLASH_COOKIE];
  if (!raw) return undefined;
  reply.clearCookie(FLASH_COOKIE, { path: '/' });
  try {
    const v = JSON.parse(decodeURIComponent(raw));
    return (v.kind === 'ok' || v.kind === 'down') && typeof v.text === 'string' ? { kind: v.kind, text: v.text.slice(0, 500) } : undefined;
  } catch {
    return undefined;
  }
}

const parsePrice = (raw: string | undefined): number | null => {
  const n = Number(String(raw ?? '').trim());
  return raw && String(raw).trim() && Number.isInteger(n) && n >= 0 && n <= 1_000_000 ? n : null;
};

export function registerStudioRoutes(app: FastifyInstance, deps: StudioDeps & { aiMode: AiMode; store: StoreDeps }) {
  const { db } = deps;

  /** 執行一個使用者操作：成功或失敗都回到商品頁並顯示訊息。 */
  const act = async (
    req: FastifyRequest<{ Params: Params }>,
    reply: FastifyReply,
    okText: string | ((result: unknown) => string),
    fn: () => Promise<unknown>,
    anchor = '',
  ) => {
    try {
      const result = await fn();
      setFlash(reply, 'ok', typeof okText === 'function' ? okText(result) : okText);
    } catch (err) {
      if (!(err instanceof StudioError)) throw err;
      setFlash(reply, 'down', err.message);
    }
    return reply.redirect(`/products/${req.params.id}${anchor}`);
  };

  const user = (req: FastifyRequest) => req.adminUser ?? '?';

  app.get('/products/new', async (req, reply) => html(reply, newProductPage(user(req), deps.aiMode)));

  app.post<{ Body: Body }>('/products', async (req, reply) => {
    const b = req.body ?? {};
    const values = Object.fromEntries(Object.entries(b).map(([k, v]) => [k, String(v ?? '')]));
    const text = (k: string, max = 4000) => String(b[k] ?? '').trim().slice(0, max);
    try {
      if (b.target_price_twd && parsePrice(b.target_price_twd) === null) throw new StudioError('預期售價請填 0 以上的整數');
      const id = await createProduct(db, {
        title: text('title', 120), audience: text('audience'), product_type: text('product_type', 120),
        pain_points: text('pain_points'), problem: text('problem'), language: 'zh-TW',
        target_price_twd: parsePrice(b.target_price_twd), reference_notes: text('reference_notes', 20000),
        special_requests: text('special_requests'),
      }, user(req));
      setFlash(reply, 'ok', '已建立商品。下一步：產生 AI 企劃。');
      return reply.redirect(`/products/${id}`);
    } catch (err) {
      if (!(err instanceof StudioError)) throw err;
      return html(reply, newProductPage(user(req), deps.aiMode, values, err.message), 400);
    }
  });

  app.get<{ Params: Params }>('/products/:id', async (req, reply) => {
    const product = await getProduct(db, req.params.id);
    if (!product) return reply.code(404).send('找不到商品');
    const id = product.id;
    const [plan, planCount, sections, jobs, aiCalls, files] = await Promise.all([
      latestPlan(db, id),
      db.query<{ n: number }>('SELECT count(*)::int AS n FROM plans WHERE product_id = $1', [id]),
      listSections(db, id),
      db.query(
        `SELECT DISTINCT ON (dedupe_key) id::text, kind, status, attempts, max_attempts, last_error, payload, updated_at
         FROM jobs WHERE product_id = $1 ORDER BY dedupe_key, id DESC`,
        [id],
      ),
      db.query(
        `SELECT created_at, purpose, model, prompt_version, mock, input_tokens, output_tokens, cost_usd::text, ok, error
         FROM ai_calls WHERE product_id = $1 ORDER BY created_at DESC LIMIT 200`,
        [id],
      ),
      db.query(`SELECT id::text, filename, bytes, created_at FROM files WHERE product_id = $1 ORDER BY created_at DESC`, [id]),
    ]);
    const [store, listing, copies] = await Promise.all([
      storeState(deps.store),
      db.query<{ wc_product_id: number | null; wc_status: string | null; wc_permalink: string | null; price_twd: number | null; store_blurb: string | null; wc_synced_at: Date | null }>(
        'SELECT wc_product_id, wc_status, wc_permalink, price_twd, store_blurb, wc_synced_at FROM products WHERE id = $1',
        [id],
      ),
      listCopies(db, id),
    ]);
    return html(
      reply,
      productDetailPage(user(req), {
        product, ai: deps.aiMode, plan, planCount: planCount.rows[0]?.n ?? 0, sections,
        jobs: jobs.rows, aiCalls: aiCalls.rows, files: files.rows, flash: takeFlash(req, reply),
        store, listing: listing.rows[0] ?? null, copies,
      }),
    );
  });

  app.post<{ Params: Params }>('/products/:id/plan', (req, reply) =>
    act(req, reply, '已開始產生企劃，約需 30–90 秒。', () => requestPlan(deps, req.params.id, user(req))));

  app.post<{ Params: Params; Body: Body }>('/products/:id/plan/edit', (req, reply) =>
    act(req, reply, '已儲存為新版本企劃。', () =>
      editPlan(db, req.params.id, { positioning: String(req.body?.positioning ?? ''), chaptersText: String(req.body?.chapters ?? '') }, user(req))));

  app.post<{ Params: Params }>('/products/:id/plan/approve', (req, reply) =>
    act(req, reply, '企劃已核准，開始逐章生成內容。', () => approvePlan(deps, req.params.id, user(req))));

  app.post<{ Params: Params }>('/products/:id/sections/:sid/regenerate', (req, reply) =>
    act(req, reply, '已開始重新生成這一章。', () => regenerateSection(deps, req.params.id, String(req.params.sid), user(req))));

  app.get<{ Params: Params }>('/products/:id/sections/:sid/edit', async (req, reply) => {
    const product = await getProduct(db, req.params.id);
    if (!product) return reply.code(404).send('找不到商品');
    const section = (await listSections(db, product.id)).find((s) => s.id === req.params.sid);
    if (!section) return reply.code(404).send('找不到章節');
    if (product.status !== 'draft') {
      setFlash(reply, 'down', '只有「草稿」狀態的商品可以修改內容');
      return reply.redirect(`/products/${product.id}`);
    }
    return html(reply, sectionEditPage(user(req), product, section));
  });

  app.post<{ Params: Params; Body: Body }>('/products/:id/sections/:sid/edit', async (req, reply) => {
    try {
      await editSection(db, req.params.id, String(req.params.sid), String(req.body?.body ?? ''), user(req));
      setFlash(reply, 'ok', '章節已儲存為新版本。');
      return reply.redirect(`/products/${req.params.id}`);
    } catch (err) {
      if (!(err instanceof StudioError)) throw err;
      const product = await getProduct(db, req.params.id);
      const section = product ? (await listSections(db, product.id)).find((s) => s.id === req.params.sid) : undefined;
      if (!product || !section) return reply.code(404).send(err.message);
      return html(reply, sectionEditPage(user(req), product, { ...section, body_md: String(req.body?.body ?? '') }, err.message), 400);
    }
  });

  app.post<{ Params: Params }>('/products/:id/submit', (req, reply) =>
    act(req, reply, '已送出審核。', () => submitForReview(db, req.params.id, user(req))));

  app.post<{ Params: Params; Body: Body }>('/products/:id/reject', (req, reply) =>
    act(req, reply, '已退回修改，商品回到草稿狀態。', () => rejectReview(db, req.params.id, user(req), String(req.body?.reason ?? '').slice(0, 500))));

  app.post<{ Params: Params }>('/products/:id/approve', (req, reply) =>
    act(req, reply, '審核通過，正在產生 PDF。', () => approveContent(db, req.params.id, user(req))));

  app.post<{ Params: Params }>('/products/:id/render', (req, reply) =>
    act(req, reply, '已開始產生 PDF。', () => retryRender(db, req.params.id, user(req))));

  // ── 商店上架（Phase 3）──
  app.post<{ Params: Params; Body: Body }>('/products/:id/store/sync', (req, reply) =>
    act(req, reply, '商店草稿已建立／更新。請到 WordPress 檢查商品頁，確認無誤再按「正式上架」。', () =>
      syncStoreDraft(deps.store, req.params.id, {
        priceTwd: Number(String(req.body?.price_twd ?? '').trim()),
        blurb: String(req.body?.blurb ?? '').slice(0, 1000),
      }, user(req))));

  app.post<{ Params: Params; Body: Body }>('/products/:id/store/publish', (req, reply) =>
    act(req, reply, '商品已正式上架。', async () => {
      if (req.body?.confirm !== 'yes') throw new StudioError('請先勾選「我已檢查過商品頁、價格與下載檔案」');
      await publishToStore(deps.store, req.params.id, user(req));
    }));

  app.post<{ Params: Params }>('/products/:id/store/unpublish', (req, reply) =>
    act(req, reply, '商品已下架（改回草稿）。已購買的顧客仍可下載。', () => unpublishFromStore(deps.store, req.params.id, user(req))));

  // ── 行銷文案（Phase 4）──
  const M = '#marketing';
  app.post<{ Params: Params }>('/products/:id/marketing/generate-all', (req, reply) =>
    act(req, reply, (n) => `已開始產生 ${n} 種文案，每種約 15–40 秒。`, () => requestMissingCopies(deps, req.params.id, user(req)), M));

  app.post<{ Params: Params }>('/products/:id/marketing/:kind/generate', (req, reply) =>
    act(req, reply, '已開始產生這一種文案。', () => requestCopy(deps, req.params.id, String(req.params.kind), user(req)), M));

  app.post<{ Params: Params }>('/products/:id/marketing/:kind/approve', (req, reply) =>
    act(req, reply, '已標為可用，現在可以複製了。', () => approveCopy(db, req.params.id, String(req.params.kind), user(req)), M));

  const copyPage = async (req: FastifyRequest<{ Params: Params }>, reply: FastifyReply, draft?: string, error?: string) => {
    const product = await getProduct(db, req.params.id);
    const kind = copyKind(String(req.params.kind));
    if (!product || !kind) return reply.code(404).send('找不到文案');
    const copy = (await listCopies(db, product.id)).find((c) => c.kind === kind.kind)!;
    if (!copy.body) {
      setFlash(reply, 'down', '這種文案還沒有產生，請先產生再修改');
      return reply.redirect(`/products/${product.id}${M}`);
    }
    return html(reply, copyEditPage(user(req), product, copy, await copyRevisions(db, product.id, kind.kind), draft, error), error ? 400 : 200);
  };

  app.get<{ Params: Params }>('/products/:id/marketing/:kind/edit', (req, reply) => copyPage(req, reply));

  app.post<{ Params: Params; Body: Body }>('/products/:id/marketing/:kind/edit', async (req, reply) => {
    const body = String(req.body?.body ?? '');
    try {
      await editCopy(db, req.params.id, String(req.params.kind), body, user(req));
      setFlash(reply, 'ok', '文案已儲存為新版本，請再次審核後標為可用。');
      return reply.redirect(`/products/${req.params.id}${M}`);
    } catch (err) {
      if (!(err instanceof StudioError)) throw err;
      return copyPage(req, reply, body, err.message);
    }
  });

  app.get<{ Params: Params }>('/products/:id/preview', async (req, reply) => {
    const product = await getProduct(db, req.params.id);
    if (!product) return reply.code(404).send('找不到商品');
    const markdown = assembleMarkdown(product.title, await listSections(db, product.id));
    return html(reply, previewPage(user(req), product, markdown));
  });

  // 檔案下載：必須登入（全域登入檢查），且檔案路徑只從資料庫取得，不接受使用者輸入的路徑
  app.get<{ Params: Params }>('/products/:id/files/:fid', async (req, reply) => {
    if (!/^\d+$/.test(String(req.params.fid)) || !(await getProduct(db, req.params.id))) return reply.code(404).send('找不到檔案');
    const { rows } = await db.query<{ filename: string; storage_path: string }>(
      'SELECT filename, storage_path FROM files WHERE id = $1 AND product_id = $2',
      [req.params.fid, req.params.id],
    );
    const file = rows[0];
    if (!file) return reply.code(404).send('找不到檔案');
    const root = path.resolve(deps.filesDir);
    const full = path.resolve(root, file.storage_path);
    if (!full.startsWith(root + path.sep)) return reply.code(404).send('找不到檔案');
    try {
      await stat(full);
    } catch {
      return reply.code(410).send('檔案已不存在，請重新產生 PDF');
    }
    return reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `attachment; filename="product.pdf"; filename*=UTF-8''${encodeURIComponent(file.filename)}`)
      .header('cache-control', 'private, no-store')
      .send(createReadStream(full));
  });
}
