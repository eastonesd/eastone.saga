import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type AiClient, classifyAiError, estimateCostUsd } from './ai.js';
import { audit, type Db } from './db.js';
import { enqueue, type Job, JobError, type JobHandlers } from './jobs.js';
import {
  PLAN_PROMPT_VERSION,
  type Plan,
  type ProductBrief,
  SECTION_PROMPT_VERSION,
  planRequest,
  sectionRequest,
  validatePlan,
} from './prompts.js';

/** 使用者操作不符合目前狀態時拋出，訊息會直接顯示在畫面上。 */
export class StudioError extends Error {}

export interface StudioDeps {
  db: Db;
  ai: AiClient | null;
  converterUrl: string;
  filesDir: string;
  fetchImpl?: typeof fetch;
}

export interface ProductRow extends ProductBrief {
  id: string;
  status: string;
  created_at: Date;
  updated_at: Date;
}

const BRIEF_COLUMNS = 'title, audience, product_type, pain_points, problem, language, target_price_twd, reference_notes, special_requests';

export async function getProduct(db: Pick<Db, 'query'>, id: string): Promise<ProductRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows } = await db.query<ProductRow>(`SELECT id, status, created_at, updated_at, ${BRIEF_COLUMNS} FROM products WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

function requireAi(ai: AiClient | null): AiClient {
  if (!ai) throw new StudioError('尚未設定 Claude API 金鑰。請在 .env 填入 ANTHROPIC_API_KEY 後重新執行 START.bat（或設定 AI_MOCK=true 以模擬模式測試流程）。');
  return ai;
}

/** 只在目前狀態符合時才轉換，避免兩個操作同時改狀態造成錯亂。 */
async function transition(db: Pick<Db, 'query'>, id: string, from: string[], to: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE products SET status = $3, updated_at = now() WHERE id = $1 AND status = ANY($2::text[])`,
    [id, from, to],
  );
  return (rowCount ?? 0) > 0;
}

// ── 建立商品 ────────────────────────────────────────────────

export async function createProduct(db: Db, brief: ProductBrief, actor: string): Promise<string> {
  if (!brief.title.trim()) throw new StudioError('請填寫商品名稱');
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO products (${BRIEF_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      brief.title.trim(), brief.audience, brief.product_type, brief.pain_points, brief.problem,
      brief.language || 'zh-TW', brief.target_price_twd, brief.reference_notes, brief.special_requests,
    ],
  );
  const id = rows[0]!.id;
  await audit(db, { actor, action: 'product_create', target: id, detail: { title: brief.title } });
  return id;
}

// ── 企劃 ──────────────────────────────────────────────────

export async function requestPlan(deps: StudioDeps, productId: string, actor: string): Promise<void> {
  requireAi(deps.ai);
  const product = await getProduct(deps.db, productId);
  if (!product) throw new StudioError('找不到商品');
  if (!['idea', 'planning'].includes(product.status)) throw new StudioError('企劃已核准，無法重新生成');
  await transition(deps.db, productId, ['idea', 'planning'], 'planning');
  const jobId = await enqueue(deps.db, { productId, kind: 'plan', dedupeKey: `plan:${productId}` });
  if (!jobId) throw new StudioError('企劃已在生成中，請稍候');
  await audit(deps.db, { actor, action: 'plan_request', target: productId });
}

export async function latestPlan(db: Pick<Db, 'query'>, productId: string) {
  const { rows } = await db.query<{ id: string; version: number; content: Plan; source: string; approved_at: Date | null; created_at: Date }>(
    `SELECT id, version, content, source, approved_at, created_at FROM plans WHERE product_id = $1 ORDER BY version DESC LIMIT 1`,
    [productId],
  );
  return rows[0] ?? null;
}

async function insertPlanVersion(db: Pick<Db, 'query'>, productId: string, content: Plan, source: 'ai' | 'edit', aiCallId: string | null) {
  await db.query(
    `INSERT INTO plans (product_id, version, content, source, ai_call_id)
     VALUES ($1, COALESCE((SELECT max(version) FROM plans WHERE product_id = $1), 0) + 1, $2, $3, $4)`,
    [productId, JSON.stringify(content), source, aiCallId],
  );
}

/**
 * 人工修改企劃：定位與章節大綱。每次修改都另存新版本，舊版保留。
 * chaptersText 每行一章，格式「標題｜說明」（說明可省略）。
 */
export async function editPlan(db: Db, productId: string, input: { positioning: string; chaptersText: string }, actor: string) {
  const product = await getProduct(db, productId);
  if (!product) throw new StudioError('找不到商品');
  if (product.status !== 'planning') throw new StudioError('只有尚未核准的企劃可以修改');
  const current = await latestPlan(db, productId);
  if (!current) throw new StudioError('尚未產生企劃');

  const chapters = input.chaptersText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [heading, ...rest] = line.split(/[｜|]/);
      return { heading: (heading ?? '').trim(), brief: rest.join('｜').trim() };
    })
    .filter((c) => c.heading);
  if (chapters.length === 0) throw new StudioError('至少需要一個章節');
  if (chapters.length > 20) throw new StudioError('章節最多 20 個');
  if (!input.positioning.trim()) throw new StudioError('商品定位不可空白');

  await insertPlanVersion(db, productId, { ...current.content, positioning: input.positioning.trim(), chapters }, 'edit', null);
  await audit(db, { actor, action: 'plan_edit', target: productId, detail: { fromVersion: current.version } });
}

/** 核准企劃：鎖定最新版本、依大綱建立章節，並排入所有章節的生成任務。 */
export async function approvePlan(deps: StudioDeps, productId: string, actor: string): Promise<void> {
  requireAi(deps.ai);
  const client = await deps.db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ status: string }>('SELECT status FROM products WHERE id = $1 FOR UPDATE', [productId]);
    if (!rows[0]) throw new StudioError('找不到商品');
    if (rows[0].status !== 'planning') throw new StudioError('目前狀態無法核准企劃');
    const plan = await latestPlan(client, productId);
    if (!plan) throw new StudioError('尚未產生企劃');
    const active = await client.query(`SELECT 1 FROM jobs WHERE product_id = $1 AND kind = 'plan' AND status IN ('queued','running')`, [productId]);
    if (active.rowCount) throw new StudioError('企劃還在生成中，請等完成後再核准');

    await client.query('UPDATE plans SET approved_at = now(), approved_by = $2 WHERE id = $1', [plan.id, actor]);
    for (const [i, c] of plan.content.chapters.entries()) {
      const { rows: s } = await client.query<{ id: string }>(
        'INSERT INTO sections (product_id, position, heading, brief) VALUES ($1, $2, $3, $4) RETURNING id',
        [productId, i + 1, c.heading, c.brief],
      );
      await enqueue(client, { productId, kind: 'section', dedupeKey: `section:${s[0]!.id}`, payload: { sectionId: s[0]!.id } });
    }
    await client.query(`UPDATE products SET status = 'draft', updated_at = now() WHERE id = $1`, [productId]);
    await audit(client, { actor, action: 'plan_approve', target: productId, detail: { version: plan.version } });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ── 章節內容 ────────────────────────────────────────────────

export async function listSections(db: Pick<Db, 'query'>, productId: string) {
  const { rows } = await db.query<{ id: string; position: number; heading: string; brief: string; body_md: string | null; revision: number; updated_at: Date }>(
    'SELECT id::text, position, heading, brief, body_md, revision, updated_at FROM sections WHERE product_id = $1 ORDER BY position',
    [productId],
  );
  return rows;
}

async function requireDraftSection(db: Db, productId: string, sectionId: string) {
  const product = await getProduct(db, productId);
  if (!product) throw new StudioError('找不到商品');
  if (product.status !== 'draft') throw new StudioError('只有「草稿」狀態的商品可以修改內容；若已送審，請先退回修改');
  const { rows } = await db.query<{ id: string; heading: string }>('SELECT id::text, heading FROM sections WHERE id = $1 AND product_id = $2', [sectionId, productId]);
  if (!rows[0]) throw new StudioError('找不到章節');
  return rows[0];
}

/** 只重新生成指定章節，其他章節不受影響、不重複花費。 */
export async function regenerateSection(deps: StudioDeps, productId: string, sectionId: string, actor: string) {
  requireAi(deps.ai);
  const section = await requireDraftSection(deps.db, productId, sectionId);
  const jobId = await enqueue(deps.db, { productId, kind: 'section', dedupeKey: `section:${sectionId}`, payload: { sectionId } });
  if (!jobId) throw new StudioError(`「${section.heading}」已在生成中，請稍候`);
  await audit(deps.db, { actor, action: 'section_regenerate', target: productId, detail: { sectionId } });
}

async function saveSectionRevision(db: Pick<Db, 'query'>, sectionId: string, body: string, source: 'ai' | 'edit', aiCallId: string | null, actor: string) {
  const { rows } = await db.query<{ revision: number }>(
    'UPDATE sections SET body_md = $2, revision = revision + 1, updated_at = now() WHERE id = $1 RETURNING revision',
    [sectionId, body],
  );
  await db.query(
    'INSERT INTO section_revisions (section_id, revision, body_md, source, ai_call_id, actor) VALUES ($1, $2, $3, $4, $5, $6)',
    [sectionId, rows[0]!.revision, body, source, aiCallId, actor],
  );
}

export async function editSection(db: Db, productId: string, sectionId: string, body: string, actor: string) {
  await requireDraftSection(db, productId, sectionId);
  if (!body.trim()) throw new StudioError('章節內容不可空白');
  const active = await db.query(`SELECT 1 FROM jobs WHERE dedupe_key = $1 AND status IN ('queued','running')`, [`section:${sectionId}`]);
  if (active.rowCount) throw new StudioError('這個章節正在由 AI 重新生成，請等完成後再修改');
  await saveSectionRevision(db, sectionId, body.trim(), 'edit', null, actor);
  await audit(db, { actor, action: 'section_edit', target: productId, detail: { sectionId } });
}

// ── 審核 ──────────────────────────────────────────────────

export async function submitForReview(db: Db, productId: string, actor: string) {
  const product = await getProduct(db, productId);
  if (!product) throw new StudioError('找不到商品');
  if (product.status !== 'draft') throw new StudioError('只有草稿可以送出審核');
  const sections = await listSections(db, productId);
  const missing = sections.filter((s) => !s.body_md);
  if (sections.length === 0 || missing.length > 0) {
    throw new StudioError(`還有 ${missing.length} 個章節沒有內容：${missing.map((s) => s.heading).join('、')}`);
  }
  const active = await db.query(`SELECT 1 FROM jobs WHERE product_id = $1 AND status IN ('queued','running')`, [productId]);
  if (active.rowCount) throw new StudioError('還有章節在生成中，請等完成後再送審');
  if (!(await transition(db, productId, ['draft'], 'review'))) throw new StudioError('狀態已變更，請重新整理頁面');
  await audit(db, { actor, action: 'submit_review', target: productId });
}

export async function rejectReview(db: Db, productId: string, actor: string, reason: string) {
  if (!(await transition(db, productId, ['review'], 'draft'))) throw new StudioError('只有「待審核」的商品可以退回');
  await audit(db, { actor, action: 'review_reject', target: productId, detail: { reason } });
}

/** 審核通過：內容鎖定，並排入 PDF 產生任務。 */
export async function approveContent(db: Db, productId: string, actor: string) {
  if (!(await transition(db, productId, ['review'], 'approved'))) throw new StudioError('只有「待審核」的商品可以核准');
  await enqueue(db, { productId, kind: 'render', dedupeKey: `render:${productId}` });
  await audit(db, { actor, action: 'review_approve', target: productId });
}

/** PDF 產生失敗時，從「審核通過」重新排入產生任務。 */
export async function retryRender(db: Db, productId: string, actor: string) {
  const product = await getProduct(db, productId);
  if (!product || !['approved', 'ready'].includes(product.status)) throw new StudioError('只有審核通過的商品可以產生 PDF');
  const jobId = await enqueue(db, { productId, kind: 'render', dedupeKey: `render:${productId}` });
  if (!jobId) throw new StudioError('PDF 正在產生中');
  await audit(db, { actor, action: 'render_request', target: productId });
}

export function assembleMarkdown(title: string, sections: Array<{ heading: string; body_md: string | null }>): string {
  return [`# ${title}`, ...sections.map((s) => `## ${s.heading}\n\n${s.body_md ?? ''}`)].join('\n\n');
}

/** 生產流程的任務處理器；行銷文案的處理器在 marketing.ts。 */
export type StudioJobHandlers = Omit<JobHandlers, 'marketing'>;

// ── 背景任務處理 ────────────────────────────────────────────

export async function recordAiCall(
  db: Pick<Db, 'query'>,
  entry: { productId: string; purpose: string; model: string; promptVersion: string; mock: boolean; inputTokens: number; outputTokens: number; ok: boolean; error?: string; durationMs: number },
): Promise<string> {
  const cost = entry.ok ? estimateCostUsd(entry.model, entry.inputTokens, entry.outputTokens, entry.mock) : 0;
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO ai_calls (product_id, purpose, model, prompt_version, mock, input_tokens, output_tokens, cost_usd, ok, error, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id::text`,
    [entry.productId, entry.purpose, entry.model, entry.promptVersion, entry.mock, entry.inputTokens, entry.outputTokens, cost, entry.ok, entry.error ?? null, entry.durationMs],
  );
  return rows[0]!.id;
}

/** 呼叫 AI 並記錄結果（成功或失敗都記）。 */
export async function callAi<T>(deps: StudioDeps, productId: string, purpose: string, promptVersion: string, req: Parameters<AiClient['generate']>[0]) {
  const ai = deps.ai;
  if (!ai) throw new JobError('尚未設定 Claude API 金鑰', false);
  const started = performance.now();
  try {
    const result = await ai.generate<T>(req);
    const aiCallId = await recordAiCall(deps.db, {
      productId, purpose, model: result.model, promptVersion, mock: result.mock,
      inputTokens: result.inputTokens, outputTokens: result.outputTokens, ok: true, durationMs: Math.round(performance.now() - started),
    });
    return { result, aiCallId };
  } catch (err) {
    const jobErr = classifyAiError(err);
    await recordAiCall(deps.db, {
      productId, purpose, model: ai.model, promptVersion, mock: ai.mock, inputTokens: 0, outputTokens: 0,
      ok: false, error: jobErr.message, durationMs: Math.round(performance.now() - started),
    });
    throw jobErr;
  }
}

export function createJobHandlers(deps: StudioDeps): StudioJobHandlers {
  return {
    plan: async (job: Job) => {
      const product = await getProduct(deps.db, job.product_id);
      if (!product || product.status !== 'planning') return; // 狀態已變，不需執行
      const { result, aiCallId } = await callAi<unknown>(deps, product.id, 'plan', PLAN_PROMPT_VERSION, planRequest(product));
      let plan: Plan;
      try {
        plan = validatePlan(result.data);
      } catch (err) {
        throw new JobError((err as Error).message, true);
      }
      await insertPlanVersion(deps.db, product.id, plan, 'ai', aiCallId);
    },

    section: async (job: Job) => {
      const sectionId = String(job.payload.sectionId ?? '');
      const product = await getProduct(deps.db, job.product_id);
      if (!product || product.status !== 'draft') return;
      const { rows } = await deps.db.query<{ id: string; position: number; heading: string; brief: string }>(
        'SELECT id::text, position, heading, brief FROM sections WHERE id = $1 AND product_id = $2',
        [sectionId, product.id],
      );
      const section = rows[0];
      if (!section) return;
      const { rows: planRows } = await deps.db.query<{ content: Plan }>(
        'SELECT content FROM plans WHERE product_id = $1 AND approved_at IS NOT NULL ORDER BY version DESC LIMIT 1',
        [product.id],
      );
      if (!planRows[0]) throw new JobError('找不到已核准的企劃', false);

      const { result, aiCallId } = await callAi<{ markdown?: string }>(
        deps, product.id, 'section', SECTION_PROMPT_VERSION, sectionRequest(product, planRows[0].content, section),
      );
      const body = String(result.data?.markdown ?? '').trim();
      if (!body) throw new JobError('AI 回傳的章節內容是空的', true);
      await saveSectionRevision(deps.db, section.id, body, 'ai', aiCallId, 'AI');
    },

    render: async (job: Job) => {
      const product = await getProduct(deps.db, job.product_id);
      if (!product || !['approved', 'ready'].includes(product.status)) return;
      const sections = await listSections(deps.db, product.id);
      const markdown = assembleMarkdown(product.title, sections);

      const fetchImpl = deps.fetchImpl ?? fetch;
      let res: Response;
      try {
        res = await fetchImpl(`${deps.converterUrl.replace(/\/$/, '')}/render`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: product.title, markdown }),
          signal: AbortSignal.timeout(120_000),
        });
      } catch {
        throw new JobError('無法連線到轉檔服務，稍後會自動重試', true);
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new JobError(`轉檔服務回應 HTTP ${res.status}：${detail.slice(0, 300)}`, res.status >= 500);
      }
      const pdf = Buffer.from(await res.arrayBuffer());
      if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new JobError('轉檔服務回傳的不是 PDF', true);

      const sha256 = createHash('sha256').update(pdf).digest('hex');
      const relative = path.join('products', product.id, `${Date.now()}-${sha256.slice(0, 12)}.pdf`);
      await mkdir(path.join(deps.filesDir, 'products', product.id), { recursive: true });
      await writeFile(path.join(deps.filesDir, relative), pdf);
      await deps.db.query(
        'INSERT INTO files (product_id, kind, filename, storage_path, bytes, sha256) VALUES ($1, $2, $3, $4, $5, $6)',
        [product.id, 'pdf', `${product.title}.pdf`, relative, pdf.length, sha256],
      );
      await transition(deps.db, product.id, ['approved'], 'ready');
    },
  };
}
