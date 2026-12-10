import MarkdownIt from 'markdown-it';
import cjkFriendly from 'markdown-it-cjk-friendly';
import type { Plan } from './prompts.js';
import type { ProductRow } from './studio.js';
import { escapeHtml, formatTime, formatUsd, page, shell, statusLabel } from './views.js';
import type { CopyRow } from './marketing.js';
import { marketingSection } from './marketingViews.js';

// html:false：AI 或使用者輸入的 HTML 一律當純文字顯示
const md = new MarkdownIt({ html: false, linkify: true, breaks: true }).use(cjkFriendly);
export const renderMarkdown = (src: string) => md.render(src);

export interface AiMode {
  enabled: boolean;
  mock: boolean;
  model: string;
}

function aiBanner(ai: AiMode): string {
  if (!ai.enabled) {
    return `<div class="notice warn">尚未設定 Claude API 金鑰，AI 生成功能暫停。請在 <code>.env</code> 填入 <code>ANTHROPIC_API_KEY</code> 後重新執行 START.bat。</div>`;
  }
  if (ai.mock) {
    return `<div class="notice warn"><strong>模擬模式</strong>：目前不會呼叫 Claude API，也不會產生費用。產出內容都標有「模擬內容」，只用來測試流程，不可當成正式商品。</div>`;
  }
  return '';
}

const flashHtml = (flash?: { kind: 'ok' | 'down'; text: string }) =>
  flash ? `<div class="notice ${flash.kind}">${escapeHtml(flash.text)}</div>` : '';

const postButton = (action: string, label: string, cls = 'btn', confirm?: string) =>
  `<form method="post" action="${escapeHtml(action)}">${confirm ? `<input type="hidden" name="confirm" value="1">` : ''}<button class="${cls}" type="submit"${confirm ? ` title="${escapeHtml(confirm)}"` : ''}>${escapeHtml(label)}</button></form>`;

// ── 新增商品 ────────────────────────────────────────────────

export function newProductPage(username: string, ai: AiMode, values: Record<string, string> = {}, error?: string): string {
  const v = (k: string) => escapeHtml(values[k] ?? '');
  const area = (name: string, label: string, hint: string, rows = 3) =>
    `<div><label for="${name}">${label}</label><textarea id="${name}" name="${name}" rows="${rows}">${v(name)}</textarea><p class="hint">${hint}</p></div>`;
  return page(
    '新增商品企劃',
    shell(
      'products',
      username,
      `<h1>新增商品企劃</h1><p class="sub">填寫商品構想，AI 會依此產生企劃草稿，您審核後才會開始製作。</p>
${aiBanner(ai)}${error ? `<div class="notice down">${escapeHtml(error)}</div>` : ''}
<form method="post" action="/products">
<div class="formgrid">
<div><label for="title">商品名稱（必填）</label><input id="title" name="title" required maxlength="120" value="${v('title')}"></div>
<div><label for="product_type">商品類型</label><input id="product_type" name="product_type" maxlength="120" value="${v('product_type')}" placeholder="例如：試算表工具包＋PDF 操作指南"></div>
<div><label for="target_price_twd">預期售價（新台幣）</label><input id="target_price_twd" name="target_price_twd" type="number" min="0" max="1000000" step="1" value="${v('target_price_twd')}"></div>
<div><label for="language">語言</label><select id="language" name="language"><option value="zh-TW">繁體中文（台灣）</option></select></div>
</div>
${area('audience', '目標客群', '誰會買？例如：剛入行 1–3 年的保險業務員')}
${area('pain_points', '使用者痛點', '他們現在遇到什麼麻煩？')}
${area('problem', '預計解決的問題', '這份商品幫他們解決什麼？')}
${area('reference_notes', '參考資料或素材', '可貼上您的筆記或想法。請勿貼上真實客戶的個人資料。', 4)}
${area('special_requests', '特殊要求', '例如：語氣要親切、不要太多專有名詞')}
<div class="actions"><button class="btn" type="submit">建立商品</button><a class="btn ghost" href="/products">取消</a></div>
</form>`,
    ),
  );
}

// ── 商品詳情 ────────────────────────────────────────────────

export interface DetailData {
  product: ProductRow;
  ai: AiMode;
  plan: { version: number; content: Plan; source: string; approved_at: Date | null; created_at: Date } | null;
  planCount: number;
  sections: Array<{ id: string; position: number; heading: string; brief: string; body_md: string | null; revision: number; updated_at: Date }>;
  jobs: Array<{ id: string; kind: string; status: string; attempts: number; max_attempts: number; last_error: string | null; payload: Record<string, unknown>; updated_at: Date }>;
  aiCalls: Array<{ created_at: Date; purpose: string; model: string; prompt_version: string; mock: boolean; input_tokens: number; output_tokens: number; cost_usd: string | null; ok: boolean; error: string | null }>;
  files: Array<{ id: string; filename: string; bytes: number; created_at: Date }>;
  flash?: { kind: 'ok' | 'down'; text: string };
  store?: { connected: boolean; storeUrl: string | null };
  copies?: CopyRow[];
  listing?: { wc_product_id: number | null; wc_status: string | null; wc_permalink: string | null; price_twd: number | null; store_blurb: string | null; wc_synced_at: Date | null } | null;
}

const PURPOSE: Record<string, string> = { plan: '企劃', section: '章節', marketing: '行銷文案' };

const list = (items: string[]) => (items.length ? `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : '<p class="muted">（無）</p>');

function planHtml(plan: Plan): string {
  return `<div class="plan">
<h3>商品定位</h3><p>${escapeHtml(plan.positioning)}</p>
<h3>目標客群分析</h3><p>${escapeHtml(plan.audience_analysis)}</p>
<h3>建議商品內容</h3>${list(plan.contents)}
<h3>章節大綱</h3><ol>${plan.chapters.map((c) => `<li><strong>${escapeHtml(c.heading)}</strong>${c.brief ? `：${escapeHtml(c.brief)}` : ''}</li>`).join('')}</ol>
<h3>建議售價</h3><p>NT$${plan.price_range.min_twd.toLocaleString()}–${plan.price_range.max_twd.toLocaleString()}。${escapeHtml(plan.price_range.rationale)}</p>
<h3>特色與差異化</h3>${list(plan.differentiators)}
<h3>製作工作清單</h3>${list(plan.tasks)}
<h3>⚠ 待驗證的事實或假設</h3>${list(plan.assumptions)}
</div>`;
}

function jobStatusText(job: DetailData['jobs'][number] | undefined): string {
  if (!job) return '';
  if (job.status === 'queued' && job.attempts > 0) return `第 ${job.attempts} 次失敗，稍後自動重試：${job.last_error ?? ''}`;
  if (job.status === 'queued') return '排隊中…';
  if (job.status === 'running') return 'AI 生成中…';
  if (job.status === 'failed') return `失敗：${job.last_error ?? '未知錯誤'}`;
  return '';
}

export function productDetailPage(username: string, d: DetailData): string {
  const { product: p } = d;
  const base = `/products/${p.id}`;
  const active = d.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
  const latestOf = (kind: string) => d.jobs.find((j) => j.kind === kind);

  const parts: string[] = [];

  // ── 依狀態顯示對應的工作區 ──
  if (p.status === 'idea') {
    parts.push(`<section><h2>第 1 步：產生 AI 企劃</h2><p class="muted">AI 會根據下方的商品資訊產生企劃草稿，您可以修改後再核准。</p>
<div class="actions">${d.ai.enabled ? postButton(`${base}/plan`, '產生 AI 企劃') : '<span class="muted">需要先設定 API 金鑰</span>'}</div></section>`);
  }

  if (p.status === 'planning') {
    const job = latestOf('plan');
    const running = job && (job.status === 'queued' || job.status === 'running');
    if (running) parts.push(`<div class="notice info">${escapeHtml(jobStatusText(job))}（頁面每 5 秒自動更新）</div>`);
    else if (job?.status === 'failed') parts.push(`<div class="notice down">企劃生成${escapeHtml(jobStatusText(job))}</div>`);

    if (d.plan) {
      const chaptersText = d.plan.content.chapters.map((c) => (c.brief ? `${c.heading}｜${c.brief}` : c.heading)).join('\n');
      parts.push(`<section><div class="row"><h2>AI 企劃（第 ${d.plan.version} 版，${d.plan.source === 'ai' ? 'AI 產生' : '人工修改'}）</h2>
<span class="pill warn">待您核准</span></div>
<div class="card plan">${planHtml(d.plan.content)}</div>
<details><summary>修改定位與章節大綱</summary>
<form method="post" action="${base}/plan/edit">
<label for="positioning">商品定位</label><textarea id="positioning" name="positioning" rows="4">${escapeHtml(d.plan.content.positioning)}</textarea>
<label for="chapters">章節大綱（每行一章，格式：標題｜說明）</label><textarea id="chapters" name="chapters" rows="8">${escapeHtml(chaptersText)}</textarea>
<div class="actions"><button class="btn" type="submit">儲存為新版本</button></div></form></details>
<div class="actions">${running ? '' : postButton(`${base}/plan/approve`, '核准企劃，開始製作內容')}
${running ? '' : postButton(`${base}/plan`, '重新生成企劃', 'btn ghost')}</div>
<p class="hint">核准後會依章節大綱逐章生成內容（每章一次 AI 呼叫）。核准後企劃即鎖定。</p></section>`);
    } else if (!running) {
      parts.push(`<div class="actions">${postButton(`${base}/plan`, '重新嘗試產生企劃')}</div>`);
    }
  }

  if (['draft', 'review', 'approved', 'ready'].includes(p.status) && d.sections.length > 0) {
    const editable = p.status === 'draft';
    const rows = d.sections
      .map((s) => {
        const job = d.jobs.find((j) => j.kind === 'section' && String(j.payload.sectionId) === s.id);
        const busy = job && (job.status === 'queued' || job.status === 'running');
        const failed = job?.status === 'failed' || (job?.status === 'queued' && job.attempts > 0);
        const state = busy || failed
          ? `<span class="${failed ? 'down' : 'muted'} small">${escapeHtml(jobStatusText(job))}</span>`
          : s.body_md
            ? `<span class="small muted">第 ${s.revision} 版 · ${escapeHtml(formatTime(s.updated_at))}</span>`
            : `<span class="small down">尚無內容</span>`;
        const actions = editable && !busy
          ? `<div class="actions">${postButton(`${base}/sections/${s.id}/regenerate`, '只重新生成這一章', 'btn small ghost')}
<a class="btn small ghost" href="${base}/sections/${s.id}/edit">手動修改</a></div>`
          : '';
        const body = s.body_md ? `<details><summary>預覽內容</summary><div class="md">${renderMarkdown(s.body_md)}</div></details>` : '';
        return `<div class="card" style="margin:10px 0"><div class="row"><strong>${s.position}. ${escapeHtml(s.heading)}</strong>${state}</div>
<p class="small muted" style="margin:4px 0 0">${escapeHtml(s.brief)}</p>${body}${actions}</div>`;
      })
      .join('');

    const head =
      p.status === 'draft'
        ? `<section><h2>第 2 步：章節內容</h2><p class="muted">逐章檢查內容，不滿意的章節可單獨重新生成或手動修改。全部完成後送出審核。</p>`
        : `<section><h2>章節內容</h2>`;
    parts.push(`${head}${rows}`);
    if (p.status === 'draft') {
      parts.push(`<div class="actions">${postButton(`${base}/submit`, '送出審核')}<a class="btn ghost" href="${base}/preview">預覽全文</a></div>`);
    }
    parts.push('</section>');
  }

  if (p.status === 'review') {
    parts.push(`<section><h2>第 3 步：人工審核</h2>
<div class="notice warn">請完整閱讀全文，特別確認【待查證】標記與專業資訊。審核通過後內容即鎖定並產生 PDF。</div>
<div class="actions"><a class="btn ghost" href="${base}/preview">閱讀全文</a>${postButton(`${base}/approve`, '審核通過，產生 PDF')}</div>
<form method="post" action="${base}/reject"><label for="reason">退回原因（選填）</label><input id="reason" name="reason" maxlength="500">
<div class="actions"><button class="btn danger" type="submit">退回修改</button></div></form></section>`);
  }

  if (p.status === 'approved' || p.status === 'ready' || p.status === 'published') {
    // 已完成的商品，最重要的是檔案：放在最上面
    const job = latestOf('render');
    const running = job && (job.status === 'queued' || job.status === 'running');
    const fileRows = d.files
      .map((f) => `<tr><td><a href="${base}/files/${f.id}">${escapeHtml(f.filename)}</a></td><td class="num">${(f.bytes / 1024).toFixed(0)} KB</td><td>${escapeHtml(formatTime(f.created_at))}</td></tr>`)
      .join('');
    parts.unshift(`<section><h2>第 4 步：商品檔案</h2>
${running ? `<div class="notice info">PDF 產生中…（頁面每 5 秒自動更新）</div>` : ''}
${job?.status === 'failed' ? `<div class="notice down">PDF ${escapeHtml(jobStatusText(job))}</div>` : ''}
${fileRows ? `<table><thead><tr><th>檔案</th><th class="num">大小</th><th>產生時間</th></tr></thead><tbody>${fileRows}</tbody></table>` : ''}
<div class="actions">${running || p.status === 'published' ? '' : postButton(`${base}/render`, fileRows ? '重新產生 PDF' : '產生 PDF', 'btn ghost')}<a class="btn ghost" href="${base}/preview">預覽全文</a></div>
<p class="hint">檔案只能在登入後下載，不會公開。${p.status === 'published' ? '已上架的商品要更新 PDF，請先下架。' : ''}</p></section>`);
  }

  if (p.status === 'ready' || p.status === 'published') {
    parts.splice(1, 0, storeSection(p, d));
  }

  // 已上架才能產生文案；下架後若已有文案，仍顯示供檢視與複製
  const copies = d.copies ?? [];
  if (p.status === 'published' || copies.some((c) => c.body)) {
    parts.push(marketingSection(p, copies, d.jobs.filter((j) => j.kind === 'marketing'), d.ai.enabled));
  }

  // ── 商品資訊與 AI 紀錄 ──
  const brief = `<details><summary>商品資訊</summary><dl>
<dt>商品類型</dt><dd>${escapeHtml(p.product_type) || '—'}</dd>
<dt>目標客群</dt><dd>${escapeHtml(p.audience) || '—'}</dd>
<dt>使用者痛點</dt><dd>${escapeHtml(p.pain_points) || '—'}</dd>
<dt>預計解決的問題</dt><dd>${escapeHtml(p.problem) || '—'}</dd>
<dt>預期售價</dt><dd>${p.target_price_twd !== null ? `NT$${p.target_price_twd.toLocaleString()}` : '—'}</dd>
<dt>參考資料</dt><dd>${escapeHtml(p.reference_notes) || '—'}</dd>
<dt>特殊要求</dt><dd>${escapeHtml(p.special_requests) || '—'}</dd></dl></details>`;

  const approvedPlan = d.plan && d.plan.approved_at && p.status !== 'planning'
    ? `<details><summary>已核准的企劃（第 ${d.plan.version} 版）</summary>${planHtml(d.plan.content)}</details>`
    : '';

  const totalCost = d.aiCalls.reduce((sum, c) => sum + (c.cost_usd ? Number(c.cost_usd) : 0), 0);
  const unknown = d.aiCalls.filter((c) => c.ok && c.cost_usd === null).length;
  const callRows = d.aiCalls
    .map(
      (c) => `<tr><td>${escapeHtml(formatTime(c.created_at))}</td><td>${PURPOSE[c.purpose] ?? escapeHtml(c.purpose)}</td>
<td>${escapeHtml(c.mock ? '模擬' : c.model)}<br><span class="small muted">${escapeHtml(c.prompt_version)}</span></td>
<td class="num">${c.input_tokens.toLocaleString()} / ${c.output_tokens.toLocaleString()}</td>
<td class="num">${c.ok ? formatUsd(c.cost_usd) : '—'}</td><td>${c.ok ? '<span class="ok">成功</span>' : `<span class="down">${escapeHtml(c.error ?? '失敗')}</span>`}</td></tr>`,
    )
    .join('');
  const aiLog = `<details><summary>AI 生成紀錄（${d.aiCalls.length} 次，估算 ${formatUsd(totalCost)}${unknown ? `，${unknown} 次無法估算` : ''}）</summary>
${callRows ? `<table><thead><tr><th>時間</th><th>用途</th><th>模型／提示詞版本</th><th class="num">輸入／輸出 token</th><th class="num">估算成本</th><th>結果</th></tr></thead><tbody>${callRows}</tbody></table>` : '<p class="muted">尚無紀錄</p>'}
<p class="hint">成本依官方牌價估算，實際金額以 Anthropic Console 帳單為準。</p></details>`;

  return page(
    p.title,
    shell(
      'products',
      username,
      `<p class="small"><a href="/products">← 商品列表</a></p>
<div class="row"><h1>${escapeHtml(p.title)}</h1><span class="pill ${p.status === 'ready' ? 'ok' : 'warn'}">${escapeHtml(statusLabel(p.status))}</span></div>
<p class="sub">建立於 ${escapeHtml(formatTime(p.created_at))}</p>
${aiBanner(d.ai)}${flashHtml(d.flash)}${parts.join('\n')}
<section><h2>資料與紀錄</h2>${brief}${approvedPlan}${aiLog}</section>`,
    ),
    { refreshSeconds: active.length > 0 ? 5 : undefined },
  );
}

// ── 商店上架 ────────────────────────────────────────────────

function storeSection(p: ProductRow, d: DetailData): string {
  const base = `/products/${p.id}`;
  const store = d.store ?? { connected: false, storeUrl: null };
  const l = d.listing;
  if (!store.connected || !store.storeUrl) {
    return `<section><h2>第 5 步：上架到商店</h2><div class="notice warn">尚未建立商店連線。請重新執行 START.bat，會自動完成 WooCommerce 的連線設定。</div></section>`;
  }
  const wcId = l?.wc_product_id ?? null;
  const price = l?.price_twd ?? p.target_price_twd ?? d.plan?.content.price_range.min_twd ?? '';
  const blurb = l?.store_blurb ?? d.plan?.content.positioning ?? '';
  const published = p.status === 'published';
  const adminUrl = wcId ? `${store.storeUrl}/wp-admin/post.php?post=${wcId}&action=edit` : '';
  const viewUrl = wcId ? (published && l?.wc_permalink ? l.wc_permalink : `${store.storeUrl}/?post_type=product&p=${wcId}&preview=true`) : '';

  const statusLine = wcId
    ? `<p>商店狀態：<strong class="${published ? 'ok' : 'warn'}">${published ? '已上架' : '草稿（顧客看不到）'}</strong>
　售價 NT$${(l?.price_twd ?? 0).toLocaleString()}
${l?.wc_synced_at ? `<span class="small muted">　最後同步 ${escapeHtml(formatTime(l.wc_synced_at))}</span>` : ''}</p>
<div class="actions"><a class="btn ghost" href="${escapeHtml(viewUrl)}" target="_blank" rel="noopener">${published ? '開啟商品頁' : '預覽商品頁'}</a>
<a class="btn ghost" href="${escapeHtml(adminUrl)}" target="_blank" rel="noopener">在 WordPress 編輯</a></div>`
    : '';

  const syncForm = `<details${wcId ? '' : ' open'}><summary>${wcId ? '修改售價或簡介並更新商店' : '建立商店草稿'}</summary>
<form method="post" action="${base}/store/sync">
<div class="formgrid">
<div><label for="price_twd">售價（新台幣，整數）</label><input id="price_twd" name="price_twd" type="number" min="1" max="1000000" step="1" required value="${escapeHtml(price)}"></div>
</div>
<label for="blurb">商品簡介（顯示在商品頁價格旁）</label><textarea id="blurb" name="blurb" rows="3" maxlength="1000" required>${escapeHtml(blurb)}</textarea>
<p class="hint">商品說明與章節目錄取自已核准的企劃；PDF 會放進 WooCommerce 受保護的下載資料夾，顧客付款後才能下載。</p>
<div class="actions"><button class="btn${wcId ? ' ghost' : ''}" type="submit">${wcId ? '更新商店商品' : '建立商店草稿'}</button></div></form></details>`;

  const publishForm = wcId && !published
    ? `<form method="post" action="${base}/store/publish" class="card" style="margin-top:12px">
<label style="display:flex;gap:8px;align-items:flex-start;color:var(--ink);margin:0"><input type="checkbox" name="confirm" value="yes" style="width:auto;margin-top:5px" required>
<span>我已在 WordPress 檢查過商品頁、售價與下載檔案</span></label>
<div class="actions"><button class="btn" type="submit">正式上架</button></div></form>`
    : '';
  const unpublish = published
    ? `<div class="actions">${postButton(`${base}/store/unpublish`, '下架（改回草稿）', 'btn danger')}</div>`
    : '';

  return `<section><h2>第 5 步：上架到商店</h2>${statusLine}${syncForm}${publishForm}${unpublish}
<p class="hint">測試購買：用無痕視窗開啟商品頁下單，付款方式選「銀行轉帳」。到 WordPress「WooCommerce → 訂單」把訂單改成「完成」，顧客的「我的帳號 → 下載」才會出現檔案。</p></section>`;
}

// ── 章節編輯 ────────────────────────────────────────────────

export function sectionEditPage(
  username: string,
  product: ProductRow,
  section: { id: string; position: number; heading: string; body_md: string | null; revision: number },
  error?: string,
): string {
  const base = `/products/${product.id}`;
  return page(
    `修改：${section.heading}`,
    shell(
      'products',
      username,
      `<p class="small"><a href="${base}">← ${escapeHtml(product.title)}</a></p>
<h1>${section.position}. ${escapeHtml(section.heading)}</h1><p class="sub">目前第 ${section.revision} 版。儲存後會另存為新版本，舊版保留。</p>
${error ? `<div class="notice down">${escapeHtml(error)}</div>` : ''}
<form method="post" action="${base}/sections/${section.id}/edit">
<label for="body">章節內容（Markdown 格式，不含章標題）</label>
<textarea id="body" name="body" class="tall">${escapeHtml(section.body_md ?? '')}</textarea>
<p class="hint">### 小標題、- 條列、| 表格 |、&gt; 引用區塊（適合放可複製的範本）</p>
<div class="actions"><button class="btn" type="submit">儲存</button><a class="btn ghost" href="${base}">取消</a></div></form>`,
    ),
  );
}

// ── 全文預覽 ────────────────────────────────────────────────

export function previewPage(username: string, product: ProductRow, markdown: string): string {
  return page(
    `預覽：${product.title}`,
    shell(
      'products',
      username,
      `<p class="small"><a href="/products/${product.id}">← 回到商品</a></p>
<div class="notice info">這是內容預覽，正式 PDF 的分頁與字型會略有不同。</div>
<article class="card md">${renderMarkdown(markdown)}</article>`,
    ),
  );
}
