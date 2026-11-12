import type { CopyRow } from './marketing.js';
import type { ProductRow } from './studio.js';
import { escapeHtml, formatTime, page, shell } from './views.js';

export interface CopyJob {
  status: string;
  attempts: number;
  last_error: string | null;
  payload: Record<string, unknown>;
}

const form = (action: string, label: string, cls = 'btn small ghost') =>
  `<form method="post" action="${escapeHtml(action)}"><button class="${cls}" type="submit">${escapeHtml(label)}</button></form>`;

/** 文字框高度隨內容調整，太長就捲動 */
const rowsFor = (text: string) => Math.min(18, Math.max(4, text.split('\n').length + 1));

function jobText(job: CopyJob | undefined): { busy: boolean; failed: boolean; text: string } {
  if (!job) return { busy: false, failed: false, text: '' };
  if (job.status === 'running') return { busy: true, failed: false, text: 'AI 生成中…' };
  if (job.status === 'queued' && job.attempts > 0) return { busy: true, failed: true, text: `第 ${job.attempts} 次失敗，稍後自動重試：${job.last_error ?? ''}` };
  if (job.status === 'queued') return { busy: true, failed: false, text: '排隊中…' };
  if (job.status === 'failed') return { busy: false, failed: true, text: `上次生成失敗：${job.last_error ?? '未知錯誤'}` };
  return { busy: false, failed: false, text: '' };
}

/** 商品頁的「行銷文案」區塊。已上架才能產生；下架後已產生的文案仍可檢視與複製。 */
export function marketingSection(p: ProductRow, copies: CopyRow[], jobs: CopyJob[], aiEnabled: boolean): string {
  const base = `/products/${p.id}/marketing`;
  const canGenerate = p.status === 'published' && aiEnabled;
  const jobFor = (c: CopyRow) => (c.id ? jobs.find((j) => String(j.payload.copyId) === c.id) : undefined);
  const missing = copies.filter((c) => !c.body && !jobText(jobFor(c)).busy).length;
  const approved = copies.filter((c) => c.status === 'approved').length;

  const cards = copies
    .map((c) => {
      const j = jobText(jobFor(c));
      const state = j.text
        ? `<span class="small ${j.failed ? 'down' : 'muted'}">${escapeHtml(j.text)}</span>`
        : !c.body
          ? '<span class="small muted">尚未產生</span>'
          : c.status === 'approved'
            ? `<span class="pill ok">可用</span>`
            : `<span class="pill warn">待審核</span>`;
      const meta = c.body
        ? `<p class="small muted" style="margin:4px 0 0">第 ${c.revision} 版${c.updated_at ? ` · ${escapeHtml(formatTime(c.updated_at))}` : ''}${c.status === 'approved' && c.approved_by ? ` · ${escapeHtml(c.approved_by)} 確認可用` : ''}</p>`
        : `<p class="small muted" style="margin:4px 0 0">${escapeHtml(c.hint)}</p>`;
      const textId = `copy-${c.kind}`;
      const body = c.body
        ? `<textarea id="${textId}" class="copytext" readonly rows="${rowsFor(c.body)}">${escapeHtml(c.body)}</textarea>`
        : '';
      const notes = c.body && c.notes.length
        ? `<details class="inner"><summary class="small">發布前請確認（${c.notes.length}）</summary><ul class="small">${c.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul></details>`
        : '';

      const actions: string[] = [];
      if (c.body && c.status === 'approved' && !j.busy) {
        actions.push(`<button class="btn small" type="button" data-copy="${textId}">複製文案</button>`);
      }
      if (c.body && c.status === 'draft' && !j.busy) actions.push(form(`${base}/${c.kind}/approve`, '審核通過，標為可用', 'btn small'));
      if (c.body && !j.busy) actions.push(`<a class="btn small ghost" href="${base}/${c.kind}/edit">手動修改</a>`);
      if (canGenerate && !j.busy) actions.push(form(`${base}/${c.kind}/generate`, c.body ? '只重新生成這一種' : '產生'));
      const lockHint = c.body && c.status === 'draft' && !j.busy ? '<p class="hint">檢查內容後按「標為可用」才能複製。</p>' : '';

      return `<div class="card" style="margin:10px 0"><div class="row"><strong>${escapeHtml(c.label)}</strong>${state}</div>${meta}${body}${notes}
${actions.length ? `<div class="actions">${actions.join('')}</div>` : ''}${lockHint}</div>`;
    })
    .join('');

  const intro = p.status === 'published'
    ? `<p class="muted">AI 只根據已核准的企劃與章節內容撰寫，不會捏造見證、銷售數字或媒體報導。文案只會產生、不會自動發布；請逐一檢查後標為「可用」，再複製到社群或信件使用。</p>`
    : `<div class="notice warn">商品目前沒有上架，無法產生新的文案。已產生的文案仍可檢視與複製。</div>`;
  const all = canGenerate && missing > 0
    ? `<div class="actions">${form(`${base}/generate-all`, `產生全部尚未產生的文案（${missing} 種）`, 'btn')}</div>`
    : '';
  const aiOff = p.status === 'published' && !aiEnabled ? '<div class="notice warn">尚未設定 Claude API 金鑰，無法產生文案。</div>' : '';

  return `<section id="marketing"><div class="row"><h2>第 6 步：行銷文案</h2><span class="small muted">可用 ${approved}／${copies.length}</span></div>
${intro}${aiOff}${all}${cards}
<p class="hint">每種文案一次 AI 呼叫，約 US$0.01–0.03（依商品長度）。重新生成只會花這一種的費用；內容一修改就要重新審核。</p></section>`;
}

export function copyEditPage(
  username: string,
  product: ProductRow,
  copy: CopyRow,
  revisions: Array<{ revision: number; body: string; source: string; actor: string; created_at: Date }>,
  draft?: string,
  error?: string,
): string {
  const base = `/products/${product.id}`;
  const history = revisions.length
    ? revisions
        .map(
          (r) => `<details class="inner"><summary class="small">第 ${r.revision} 版 · ${r.source === 'ai' ? 'AI 產生' : `${escapeHtml(r.actor)} 修改`} · ${escapeHtml(formatTime(r.created_at))}</summary>
<textarea readonly rows="${rowsFor(r.body)}" class="copytext">${escapeHtml(r.body)}</textarea></details>`,
        )
        .join('')
    : '<p class="muted">尚無版本紀錄</p>';
  return page(
    `修改：${copy.label}`,
    shell(
      'products',
      username,
      `<p class="small"><a href="${base}#marketing">← ${escapeHtml(product.title)}</a></p>
<h1>${escapeHtml(copy.label)}</h1><p class="sub">目前第 ${copy.revision} 版。儲存後另存為新版本（舊版保留），並回到「待審核」。</p>
${error ? `<div class="notice down">${escapeHtml(error)}</div>` : ''}
<form method="post" action="${base}/marketing/${copy.kind}/edit">
<label for="body">文案內容（純文字，可直接貼上使用）</label>
<textarea id="body" name="body" class="tall">${escapeHtml(draft ?? copy.body ?? '')}</textarea>
<div class="actions"><button class="btn" type="submit">儲存為新版本</button><a class="btn ghost" href="${base}#marketing">取消</a></div></form>
<section><h2>版本紀錄</h2>${history}</section>`,
    ),
  );
}
