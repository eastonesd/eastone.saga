/**
 * Phase 4 模組 F：AI 行銷文案。
 * 只對「已上架」的商品產生；每種文案獨立生成、可單獨重新生成或手動修改，每一版都保留。
 * 文案只會生成，不會自動發布；管理者審核後標為「可用」才能複製。
 */
import { audit, type Db } from './db.js';
import { enqueue, type Job, JobError, type JobHandler } from './jobs.js';
import { COPY_KINDS, type CopyKind, MARKETING_PROMPT_VERSION, copyKind, marketingRequest, validateCopy } from './marketingPrompts.js';
import type { Plan } from './prompts.js';
import { StudioError, type StudioDeps, callAi, getProduct, listSections } from './studio.js';

export interface CopyRow {
  id: string | null;
  kind: CopyKind;
  label: string;
  hint: string;
  body: string | null;
  notes: string[];
  revision: number;
  status: 'draft' | 'approved';
  approved_at: Date | null;
  approved_by: string | null;
  updated_at: Date | null;
}

/** 六種文案依固定順序列出；尚未建立的也會出現（id 為 null）。 */
export async function listCopies(db: Pick<Db, 'query'>, productId: string): Promise<CopyRow[]> {
  const { rows } = await db.query<Omit<CopyRow, 'label' | 'hint'>>(
    `SELECT id::text, kind, body, notes, revision, status, approved_at, approved_by, updated_at
     FROM marketing_copies WHERE product_id = $1`,
    [productId],
  );
  const byKind = new Map(rows.map((r) => [r.kind, r]));
  return COPY_KINDS.map((k) => {
    const r = byKind.get(k.kind);
    return {
      id: r?.id ?? null, kind: k.kind, label: k.label, hint: k.hint,
      body: r?.body ?? null, notes: Array.isArray(r?.notes) ? r.notes : [], revision: r?.revision ?? 0,
      status: r?.status ?? 'draft', approved_at: r?.approved_at ?? null, approved_by: r?.approved_by ?? null, updated_at: r?.updated_at ?? null,
    };
  });
}

function requireKind(kind: string): CopyKind {
  const k = copyKind(kind);
  if (!k) throw new StudioError('沒有這種文案類型');
  return k.kind;
}

/** 只有已上架、且有核准企劃的商品可以產生文案（文案只能依據已核准的內容）。 */
async function requireMarketable(db: Pick<Db, 'query'>, productId: string) {
  const product = await getProduct(db, productId);
  if (!product) throw new StudioError('找不到商品');
  if (product.status !== 'published') throw new StudioError('只有「已上架」的商品可以產生行銷文案');
  return product;
}

async function ensureCopy(db: Pick<Db, 'query'>, productId: string, kind: CopyKind): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO marketing_copies (product_id, kind) VALUES ($1, $2)
     ON CONFLICT (product_id, kind) DO UPDATE SET product_id = EXCLUDED.product_id
     RETURNING id::text`,
    [productId, kind],
  );
  return rows[0]!.id;
}

const dedupeKey = (copyId: string) => `marketing:${copyId}`;

async function isGenerating(db: Pick<Db, 'query'>, copyId: string): Promise<boolean> {
  const { rowCount } = await db.query(`SELECT 1 FROM jobs WHERE dedupe_key = $1 AND status IN ('queued','running')`, [dedupeKey(copyId)]);
  return (rowCount ?? 0) > 0;
}

function requireAi(deps: StudioDeps) {
  if (!deps.ai) throw new StudioError('尚未設定 Claude API 金鑰。請在 .env 填入 ANTHROPIC_API_KEY 後重新執行 START.bat。');
}

/** 產生（或重新產生）一種文案。只排這一種，其他文案不受影響、不重複花費。 */
export async function requestCopy(deps: StudioDeps, productId: string, kind: string, actor: string): Promise<void> {
  requireAi(deps);
  const k = requireKind(kind);
  await requireMarketable(deps.db, productId);
  const copyId = await ensureCopy(deps.db, productId, k);
  const jobId = await enqueue(deps.db, { productId, kind: 'marketing', dedupeKey: dedupeKey(copyId), payload: { copyId } });
  if (!jobId) throw new StudioError(`「${copyKind(k)!.label}」已在生成中，請稍候`);
  await audit(deps.db, { actor, action: 'marketing_request', target: productId, detail: { kind: k } });
}

/** 一次產生所有「還沒有內容」的文案；已經有內容的不會重新生成（避免重複花費）。回傳排入的數量。 */
export async function requestMissingCopies(deps: StudioDeps, productId: string, actor: string): Promise<number> {
  requireAi(deps);
  await requireMarketable(deps.db, productId);
  let queued = 0;
  for (const c of await listCopies(deps.db, productId)) {
    if (c.body) continue;
    const copyId = c.id ?? (await ensureCopy(deps.db, productId, c.kind));
    if (await enqueue(deps.db, { productId, kind: 'marketing', dedupeKey: dedupeKey(copyId), payload: { copyId } })) queued++;
  }
  if (queued === 0) throw new StudioError('所有文案都已產生或正在生成中；要重新生成請按個別文案的按鈕');
  await audit(deps.db, { actor, action: 'marketing_request_all', target: productId, detail: { queued } });
  return queued;
}

async function saveRevision(
  db: Pick<Db, 'query'>,
  copyId: string,
  body: string,
  notes: string[],
  source: 'ai' | 'edit',
  aiCallId: string | null,
  actor: string,
): Promise<void> {
  // 內容一變動就回到「待審核」，必須重新確認才能使用
  const { rows } = await db.query<{ revision: number }>(
    `UPDATE marketing_copies SET body = $2, notes = $3, revision = revision + 1, status = 'draft',
       approved_at = NULL, approved_by = NULL, updated_at = now()
     WHERE id = $1 RETURNING revision`,
    [copyId, body, JSON.stringify(notes)],
  );
  await db.query(
    `INSERT INTO marketing_revisions (copy_id, revision, body, notes, source, ai_call_id, actor) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [copyId, rows[0]!.revision, body, JSON.stringify(notes), source, aiCallId, actor],
  );
}

async function existingCopy(db: Pick<Db, 'query'>, productId: string, kind: CopyKind) {
  const { rows } = await db.query<{ id: string; body: string | null; status: string; notes: string[] }>(
    'SELECT id::text, body, status, notes FROM marketing_copies WHERE product_id = $1 AND kind = $2',
    [productId, kind],
  );
  return rows[0] ?? null;
}

/** 手動修改：另存新版本，並回到「待審核」。 */
export async function editCopy(db: Db, productId: string, kind: string, body: string, actor: string): Promise<void> {
  const k = requireKind(kind);
  if (!(await getProduct(db, productId))) throw new StudioError('找不到商品');
  const text = body.replace(/\r\n/g, '\n').trim();
  if (!text) throw new StudioError('文案內容不可空白');
  if (text.length > 20000) throw new StudioError('文案太長（上限 20,000 字）');
  const copy = await existingCopy(db, productId, k);
  if (!copy?.body) throw new StudioError('這種文案還沒有產生，請先產生再修改');
  if (await isGenerating(db, copy.id)) throw new StudioError('這種文案正在由 AI 重新生成，請等完成後再修改');
  if (text === copy.body) throw new StudioError('內容沒有變更');
  await saveRevision(db, copy.id, text, copy.notes ?? [], 'edit', null, actor);
  await audit(db, { actor, action: 'marketing_edit', target: productId, detail: { kind: k } });
}

/** 審核通過：標為「可用」。沒有內容或生成中的文案不能標為可用。 */
export async function approveCopy(db: Db, productId: string, kind: string, actor: string): Promise<void> {
  const k = requireKind(kind);
  const copy = await existingCopy(db, productId, k);
  if (!copy?.body) throw new StudioError('這種文案還沒有內容，不能標為可用');
  if (await isGenerating(db, copy.id)) throw new StudioError('這種文案正在重新生成，請等完成並檢查後再標為可用');
  const { rowCount } = await db.query(
    `UPDATE marketing_copies SET status = 'approved', approved_at = now(), approved_by = $2
     WHERE id = $1 AND status = 'draft' AND body IS NOT NULL`,
    [copy.id, actor],
  );
  if (!rowCount) throw new StudioError('這份文案已經是「可用」狀態');
  await audit(db, { actor, action: 'marketing_approve', target: productId, detail: { kind: k } });
}

export async function copyRevisions(db: Pick<Db, 'query'>, productId: string, kind: CopyKind) {
  const { rows } = await db.query<{ revision: number; body: string; source: string; actor: string; created_at: Date }>(
    `SELECT r.revision, r.body, r.source, r.actor, r.created_at
     FROM marketing_revisions r JOIN marketing_copies c ON c.id = r.copy_id
     WHERE c.product_id = $1 AND c.kind = $2 ORDER BY r.revision DESC LIMIT 50`,
    [productId, kind],
  );
  return rows;
}

export function createMarketingHandler(deps: StudioDeps): JobHandler {
  return async (job: Job) => {
    const copyId = String(job.payload.copyId ?? '');
    const product = await getProduct(deps.db, job.product_id);
    if (!product || product.status !== 'published') return; // 已下架，不需執行
    const { rows } = await deps.db.query<{ kind: CopyKind }>(
      'SELECT kind FROM marketing_copies WHERE id = $1 AND product_id = $2',
      [copyId, product.id],
    );
    const kind = rows[0] ? copyKind(rows[0].kind) : undefined;
    if (!kind) return;

    const { rows: planRows } = await deps.db.query<{ content: Plan }>(
      'SELECT content FROM plans WHERE product_id = $1 AND approved_at IS NOT NULL ORDER BY version DESC LIMIT 1',
      [product.id],
    );
    if (!planRows[0]) throw new JobError('找不到已核准的企劃', false);
    const { rows: store } = await deps.db.query<{ price_twd: number | null; wc_permalink: string | null }>(
      'SELECT price_twd, wc_permalink FROM products WHERE id = $1',
      [product.id],
    );

    const req = marketingRequest(
      {
        brief: product,
        plan: planRows[0].content,
        priceTwd: store[0]?.price_twd ?? null,
        permalink: store[0]?.wc_permalink ?? null,
        sections: await listSections(deps.db, product.id),
      },
      kind,
    );
    const { result, aiCallId } = await callAi<unknown>(deps, product.id, 'marketing', MARKETING_PROMPT_VERSION, req);
    let copy: { text: string; notes: string[] };
    try {
      copy = validateCopy(result.data);
    } catch (err) {
      throw new JobError((err as Error).message, true);
    }
    await saveRevision(deps.db, copyId, copy.text, copy.notes, 'ai', aiCallId, 'AI');
  };
}
