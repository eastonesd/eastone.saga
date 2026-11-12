import {
  type AiCostSummary, type EstimateSettings, type OrdersResult, PERIODS, type Period, estimateProfit,
} from './operations.js';
import { escapeHtml, formatTime, formatUsd, page, shell } from './views.js';

const ORDER_STATUS: Record<string, string> = {
  completed: '完成', processing: '處理中', 'on-hold': '保留（等待確認付款）', pending: '待付款',
  cancelled: '已取消', refunded: '已退款', failed: '付款失敗', 'checkout-draft': '結帳未完成', draft: '草稿',
};
const PURPOSE: Record<string, string> = { plan: '企劃', section: '章節', marketing: '行銷文案' };

/** 分 → 「NT$1,234」；有小數才顯示小數 */
export const formatMoney = (cents: number, currency = 'TWD'): string => {
  const prefix = currency === 'TWD' ? 'NT$' : `${currency} `;
  const sign = cents < 0 ? '−' : '';
  const abs = Math.abs(cents) / 100;
  const digits = Number.isInteger(abs) ? 0 : 2;
  return `${sign}${prefix}${abs.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};

const REAL = '<span class="tag real">真實數據</span>';
const EST = '<span class="tag est">估算</span>';
const kpi = (label: string, value: string, sub = '') =>
  `<div class="kpi"><div class="l">${escapeHtml(label)}</div><div class="v">${value}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;

export interface OperationsData {
  period: Period;
  orders: OrdersResult;
  ai: AiCostSummary;
  settings: EstimateSettings;
  storeUrl: string | null;
  flash?: { kind: 'ok' | 'down'; text: string };
}

function ordersSection(d: OperationsData): string {
  const head = `<div class="row"><h2>銷售（來自 WooCommerce 訂單）</h2>${REAL}</div>`;
  if (!d.orders.ok) {
    return `<section>${head}<div class="notice down"><strong>無法讀取訂單</strong>：${escapeHtml(d.orders.error)}<br>
<span class="small">以下銷售數字暫時無法顯示（不是 0）。請確認 Docker 已啟動、WordPress 正常後重新整理。</span></div>
<div class="kpis">${kpi('已完成訂單', '—')}${kpi('營業額', '—')}${kpi('退款金額', '—')}${kpi('淨營業額', '—')}</div></section>`;
  }
  const s = d.orders.summary;
  if (s.orderCount === 0) {
    return `<section>${head}<div class="empty">這段期間沒有任何訂單。</div></section>`;
  }
  const cur = s.currencies.length === 1 ? s.currencies[0]! : 'TWD';
  const mixed = s.currencies.length > 1 ? `<div class="notice warn">訂單有多種幣別（${escapeHtml(s.currencies.join('、'))}），金額未換算，合計僅供參考。</div>` : '';
  const truncated = d.orders.truncated ? '<div class="notice warn">訂單超過 5,000 筆，只統計了最新的 5,000 筆。請縮小期間。</div>' : '';

  const statusRows = Object.entries(s.statusCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `<tr><td>${escapeHtml(ORDER_STATUS[k] ?? k)}</td><td class="num">${n}</td></tr>`)
    .join('');
  const ranking = s.ranking.length
    ? `<table><thead><tr><th>#</th><th>商品</th><th class="num">售出數量</th><th class="num">銷售金額</th></tr></thead><tbody>${s.ranking
        .map((r, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(r.name)}</td><td class="num">${r.quantity}</td><td class="num">${formatMoney(r.cents, cur)}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">這段期間還沒有已完成的訂單。</div>';
  const recent = s.recent
    .map((o) => {
      const link = d.storeUrl ? `<a href="${escapeHtml(`${d.storeUrl}/wp-admin/post.php?post=${o.id}&action=edit`)}" target="_blank" rel="noopener">#${escapeHtml(o.number)}</a>` : `#${escapeHtml(o.number)}`;
      const date = o.date_created_gmt ? formatTime(new Date(`${o.date_created_gmt}Z`)) : '—';
      return `<tr><td>${link}</td><td>${escapeHtml(date)}</td><td>${escapeHtml(ORDER_STATUS[o.status] ?? o.status)}</td>
<td>${escapeHtml(o.payment_method_title || '—')}</td><td class="num">${formatMoney(Math.round(Number(o.total) * 100) || 0, o.currency || cur)}</td></tr>`;
    })
    .join('');

  return `<section>${head}${mixed}${truncated}
<div class="kpis">
${kpi('已完成訂單', `${s.completedCount} 筆`, `全部訂單 ${s.orderCount} 筆`)}
${kpi('營業額', formatMoney(s.completedCents, cur), '已完成訂單的總額')}
${kpi('退款金額', formatMoney(s.refundCents, cur), '所有訂單的退款合計')}
${kpi('淨營業額', formatMoney(s.netCents, cur), '營業額扣除其上的退款')}
</div>
<p class="hint">營業額只計算「完成」狀態的訂單（顧客已可下載）。營業額不是淨利，尚未扣除手續費、稅金與其他成本。</p>
<h3 style="font-size:15px;margin:22px 0 8px">商品銷售排行</h3>${ranking}
<details><summary>訂單狀態分布</summary><table><thead><tr><th>狀態</th><th class="num">筆數</th></tr></thead><tbody>${statusRows}</tbody></table></details>
<details><summary>最近 ${s.recent.length} 筆訂單</summary><table><thead><tr><th>訂單</th><th>建立時間</th><th>狀態</th><th>付款方式</th><th class="num">金額</th></tr></thead><tbody>${recent}</tbody></table>
<p class="hint">測試訂單（例如銀行轉帳測試）也會計入；正式上線前可在 WordPress 把測試訂單刪除或改為「已取消」。</p></details></section>`;
}

function aiSection(d: OperationsData): string {
  const a = d.ai;
  const rows = a.byPurpose
    .map((p) => `<tr><td>${escapeHtml(PURPOSE[p.purpose] ?? p.purpose)}</td><td class="num">${p.calls}</td><td class="num">${formatUsd(p.usd)}</td></tr>`)
    .join('');
  return `<section><div class="row"><h2>AI 成本</h2>${EST}</div>
${a.calls === 0 ? '<div class="empty">這段期間沒有 AI 呼叫。</div>' : `<div class="kpis">
${kpi('AI 呼叫次數', `${a.calls}`, `失敗 ${a.failed}${a.mockCalls ? `，模擬 ${a.mockCalls}` : ''}`)}
${kpi('AI 總成本', formatUsd(a.totalUsd), `約 ${formatMoney(Math.round(a.totalUsd * d.settings.usdTwd * 100))}${a.unknownCost ? `；另有 ${a.unknownCost} 次無法估算` : ''}`)}
${kpi('每件商品平均製作成本', a.avgProductionUsd === null ? '—' : formatUsd(a.avgProductionUsd), `企劃＋章節，已完成 ${a.finishedProducts} 件（不分期間）`)}
</div>
<details><summary>依用途</summary><table><thead><tr><th>用途</th><th class="num">次數</th><th class="num">估算成本</th></tr></thead><tbody>${rows}</tbody></table></details>`}
<p class="hint">依官方牌價與實際 token 用量估算；實際金額以 Anthropic Console 帳單為準。</p></section>`;
}

function profitSection(d: OperationsData): string {
  const head = `<div class="row"><h2>估算毛利</h2>${EST}</div>`;
  const p = estimateProfit(d.orders, d.ai, d.settings);
  if (!p.ok) return `<section>${head}<div class="notice warn">${escapeHtml(p.reason)}</div></section>`;
  if (d.orders.ok && d.orders.summary.completedCount === 0) {
    return `<section>${head}<div class="empty">這段期間沒有已完成的訂單，無法估算毛利。</div></section>`;
  }
  const v = p.value;
  const s = d.settings;
  return `<section>${head}
<table><tbody>
<tr><td>淨營業額 ${REAL}</td><td class="num">${formatMoney(v.netCents)}</td></tr>
<tr><td>− 金流手續費 ${EST}<br><span class="small muted">已完成訂單總額 × ${s.feePercent}%${s.feeFixedTwd ? ` ＋ 每筆 NT$${s.feeFixedTwd}` : ''}</span></td><td class="num">${formatMoney(-v.feeCents)}</td></tr>
<tr><td>− AI 成本 ${EST}<br><span class="small muted">${formatUsd(d.ai.totalUsd)} × 匯率 ${s.usdTwd}</span></td><td class="num">${formatMoney(-v.aiCents)}</td></tr>
<tr><td><strong>估算毛利</strong></td><td class="num"><strong class="${v.grossCents < 0 ? 'down' : 'ok'}">${formatMoney(v.grossCents)}</strong></td></tr>
</tbody></table>
<p class="hint">這是粗估，不是會計淨利：未扣除稅金、主機與網域、綠界月費等其他成本；退款的手續費是否退還也未計入。</p></section>`;
}

function settingsSection(d: OperationsData): string {
  const s = d.settings;
  return `<section><details${s.isDefault ? ' open' : ''}><summary>估算參數${s.isDefault ? '（目前是預設值，請依您的綠界合約調整）' : ''}</summary>
<form method="post" action="/operations/settings">
<div class="inline">
<div><label for="fee_percent">金流手續費率（%）</label><input id="fee_percent" name="fee_percent" type="number" min="0" max="20" step="0.01" required value="${s.feePercent}"></div>
<div><label for="fee_fixed">每筆固定手續費（新台幣）</label><input id="fee_fixed" name="fee_fixed" type="number" min="0" max="1000" step="0.01" required value="${s.feeFixedTwd}"></div>
<div><label for="usd_twd">美元兌新台幣匯率</label><input id="usd_twd" name="usd_twd" type="number" min="1" max="100" step="0.01" required value="${s.usdTwd}"></div>
</div>
<div class="actions"><button class="btn" type="submit">儲存</button></div></form>
${s.updatedAt ? `<p class="hint">最後由 ${escapeHtml(s.updatedBy ?? '')} 於 ${escapeHtml(formatTime(s.updatedAt))} 修改</p>` : ''}</details></section>`;
}

export function operationsPage(username: string, d: OperationsData): string {
  const tabs = PERIODS.map(
    (p) => `<a class="btn small${p.key === d.period ? '' : ' ghost'}" href="/operations?period=${p.key}">${p.label}</a>`,
  ).join('');
  return page(
    '營運',
    shell(
      'operations',
      username,
      `<div class="row"><div><h1>營運儀表板</h1><p class="sub">${REAL} 直接取自商店訂單；${EST} 依設定參數推算，僅供參考。</p></div>
<div class="actions" style="margin:0">${tabs}</div></div>
${d.flash ? `<div class="notice ${d.flash.kind}">${escapeHtml(d.flash.text)}</div>` : ''}
${ordersSection(d)}${aiSection(d)}${profitSection(d)}${settingsSection(d)}`,
    ),
  );
}
