/**
 * Phase 4 模組 G：營運儀表板。
 * 真實交易數據一律來自 WooCommerce 訂單；AI 成本、金流手續費、毛利是估算，畫面上分開標示。
 * 讀不到訂單時回傳錯誤（不是 0），避免把「讀取失敗」誤認成「沒有營收」。
 */
import { audit, type Db } from './db.js';
import { StudioError } from './studio.js';
import type { StoreDeps } from './store.js';
import { type WcOrder, WooCommerceClient, WooCommerceError, loadWcCredentials } from './woocommerce.js';

// ── 估算參數 ───────────────────────────────────────────────

export interface EstimateSettings {
  /** 金流手續費率（%），依每筆已完成訂單總額估算 */
  feePercent: number;
  /** 每筆訂單固定手續費（新台幣） */
  feeFixedTwd: number;
  /** 美元兌新台幣匯率，用來把 AI 成本換算成新台幣 */
  usdTwd: number;
  /** true = 管理者尚未設定，使用預設值 */
  isDefault: boolean;
  updatedBy: string | null;
  updatedAt: Date | null;
}

const SETTINGS_KEY = 'estimates';
export const DEFAULT_ESTIMATES = { feePercent: 2.75, feeFixedTwd: 0, usdTwd: 32 };

export async function getEstimateSettings(db: Pick<Db, 'query'>): Promise<EstimateSettings> {
  const { rows } = await db.query<{ value: Partial<typeof DEFAULT_ESTIMATES>; updated_by: string; updated_at: Date }>(
    'SELECT value, updated_by, updated_at FROM app_settings WHERE key = $1',
    [SETTINGS_KEY],
  );
  const r = rows[0];
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  return {
    feePercent: num(r?.value.feePercent, DEFAULT_ESTIMATES.feePercent),
    feeFixedTwd: num(r?.value.feeFixedTwd, DEFAULT_ESTIMATES.feeFixedTwd),
    usdTwd: num(r?.value.usdTwd, DEFAULT_ESTIMATES.usdTwd),
    isDefault: !r,
    updatedBy: r?.updated_by ?? null,
    updatedAt: r?.updated_at ?? null,
  };
}

export async function saveEstimateSettings(
  db: Pick<Db, 'query'>,
  raw: { feePercent: string; feeFixedTwd: string; usdTwd: string },
  actor: string,
): Promise<void> {
  const parse = (v: string, label: string, min: number, max: number) => {
    const s = String(v ?? '').trim();
    const n = Number(s);
    if (!s || !Number.isFinite(n) || n < min || n > max) throw new StudioError(`${label}請填 ${min}–${max} 之間的數字`);
    return Math.round(n * 100) / 100;
  };
  const value = {
    feePercent: parse(raw.feePercent, '手續費率', 0, 20),
    feeFixedTwd: parse(raw.feeFixedTwd, '每筆固定手續費', 0, 1000),
    usdTwd: parse(raw.usdTwd, '美元匯率', 1, 100),
  };
  await db.query(
    `INSERT INTO app_settings (key, value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [SETTINGS_KEY, JSON.stringify(value), actor],
  );
  await audit(db, { actor, action: 'estimates_update', detail: value });
}

// ── 期間 ──────────────────────────────────────────────────

export type Period = 'all' | 'month' | 'last-month';
export const PERIODS: Array<{ key: Period; label: string }> = [
  { key: 'month', label: '本月' },
  { key: 'last-month', label: '上月' },
  { key: 'all', label: '全部' },
];
export const parsePeriod = (v: unknown): Period => (v === 'month' || v === 'last-month' ? v : 'all');

/** 以台灣時間（UTC+8，無日光節約）計算月份起訖，回傳 UTC 時間。 */
export function periodRange(period: Period, now = new Date()): { after?: Date; before?: Date } {
  if (period === 'all') return {};
  const tw = new Date(now.getTime() + 8 * 3600_000);
  const y = tw.getUTCFullYear();
  const m = tw.getUTCMonth() - (period === 'last-month' ? 1 : 0);
  const start = new Date(Date.UTC(y, m, 1) - 8 * 3600_000);
  const end = new Date(Date.UTC(y, m + 1, 1) - 8 * 3600_000);
  return period === 'month' ? { after: start } : { after: start, before: end };
}

// ── 訂單統計 ─────────────────────────────────────────────────

/** 金額一律轉成「分」計算，避免小數誤差 */
export const toCents = (v: string | number | null | undefined): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

export interface OrderSummary {
  orderCount: number;
  currencies: string[];
  statusCounts: Record<string, number>;
  completedCount: number;
  /** 已完成訂單的總額（營業額） */
  completedCents: number;
  /** 已完成訂單上的部分退款 */
  completedRefundCents: number;
  /** 所有訂單的退款合計（含整筆退款的訂單） */
  refundCents: number;
  /** 淨營業額 = 已完成訂單總額 − 其上的退款 */
  netCents: number;
  ranking: Array<{ productId: number; name: string; quantity: number; cents: number }>;
  recent: WcOrder[];
}

export function summarizeOrders(orders: WcOrder[]): OrderSummary {
  const statusCounts: Record<string, number> = {};
  const currencies = new Set<string>();
  const ranking = new Map<string, { productId: number; name: string; quantity: number; cents: number }>();
  let completedCount = 0, completedCents = 0, completedRefundCents = 0, refundCents = 0;

  for (const o of orders) {
    statusCounts[o.status] = (statusCounts[o.status] ?? 0) + 1;
    if (o.currency) currencies.add(o.currency);
    const refunds = (o.refunds ?? []).reduce((sum, r) => sum + Math.abs(toCents(r.total)), 0);
    refundCents += refunds;
    if (o.status !== 'completed') continue;
    completedCount++;
    completedCents += toCents(o.total);
    completedRefundCents += refunds;
    for (const li of o.line_items ?? []) {
      const key = li.product_id ? `id:${li.product_id}` : `name:${li.name}`;
      const row = ranking.get(key) ?? { productId: li.product_id, name: li.name, quantity: 0, cents: 0 };
      row.quantity += Number(li.quantity) || 0;
      row.cents += toCents(li.total);
      ranking.set(key, row);
    }
  }

  return {
    orderCount: orders.length,
    currencies: [...currencies],
    statusCounts,
    completedCount,
    completedCents,
    completedRefundCents,
    refundCents,
    netCents: completedCents - completedRefundCents,
    ranking: [...ranking.values()].sort((a, b) => b.cents - a.cents || b.quantity - a.quantity),
    recent: orders.slice(0, 10),
  };
}

export type OrdersResult =
  | { ok: true; summary: OrderSummary; truncated: boolean }
  | { ok: false; error: string };

export async function loadOrders(deps: StoreDeps, range: { after?: Date; before?: Date }): Promise<OrdersResult> {
  const creds = await loadWcCredentials(deps.wcKeyFile);
  if (!creds) return { ok: false, error: '尚未建立商店連線，無法讀取訂單。請重新執行 START.bat。' };
  try {
    const wc = new WooCommerceClient(creds, deps.wordpressUrl, deps.fetchImpl);
    const { orders, truncated } = await wc.listOrders({ after: range.after?.toISOString(), before: range.before?.toISOString() });
    return { ok: true, summary: summarizeOrders(orders), truncated };
  } catch (err) {
    if (err instanceof WooCommerceError) return { ok: false, error: err.message };
    return { ok: false, error: `讀取訂單時發生錯誤：${(err as Error).message}` };
  }
}

// ── AI 成本（估算） ─────────────────────────────────────────────

export interface AiCostSummary {
  calls: number;
  failed: number;
  mockCalls: number;
  /** 成功但模型未列在牌價表、無法估算成本的次數 */
  unknownCost: number;
  totalUsd: number;
  byPurpose: Array<{ purpose: string; calls: number; usd: number }>;
  /** 已完成製作（審核通過以後）的商品：企劃＋章節的平均成本 */
  finishedProducts: number;
  avgProductionUsd: number | null;
}

export async function loadAiCosts(db: Pick<Db, 'query'>, range: { after?: Date; before?: Date }): Promise<AiCostSummary> {
  const after = range.after ?? new Date(0);
  const before = range.before ?? new Date('9999-01-01T00:00:00Z');
  const [{ rows: totals }, { rows: purposes }, { rows: production }] = await Promise.all([
    db.query<{ calls: number; failed: number; mock: number; unknown: number; usd: string }>(
      `SELECT count(*)::int AS calls, count(*) FILTER (WHERE NOT ok)::int AS failed, count(*) FILTER (WHERE mock)::int AS mock,
              count(*) FILTER (WHERE ok AND cost_usd IS NULL)::int AS unknown, COALESCE(sum(cost_usd), 0)::text AS usd
       FROM ai_calls WHERE created_at >= $1 AND created_at < $2`,
      [after, before],
    ),
    db.query<{ purpose: string; calls: number; usd: string }>(
      `SELECT purpose, count(*)::int AS calls, COALESCE(sum(cost_usd), 0)::text AS usd
       FROM ai_calls WHERE created_at >= $1 AND created_at < $2 GROUP BY purpose ORDER BY purpose`,
      [after, before],
    ),
    // 每件商品的製作成本是商品本身的屬性，不受期間篩選影響
    db.query<{ n: number; avg: string | null }>(
      `SELECT count(*)::int AS n, avg(cost)::text AS avg FROM (
         SELECT p.id, COALESCE(sum(a.cost_usd) FILTER (WHERE a.purpose IN ('plan', 'section')), 0) AS cost
         FROM products p LEFT JOIN ai_calls a ON a.product_id = p.id
         WHERE p.status IN ('approved', 'ready', 'published') GROUP BY p.id
       ) t`,
    ),
  ]);
  const t = totals[0]!;
  return {
    calls: t.calls,
    failed: t.failed,
    mockCalls: t.mock,
    unknownCost: t.unknown,
    totalUsd: Number(t.usd),
    byPurpose: purposes.map((r) => ({ purpose: r.purpose, calls: r.calls, usd: Number(r.usd) })),
    finishedProducts: production[0]?.n ?? 0,
    avgProductionUsd: production[0]?.avg !== null && production[0]?.avg !== undefined ? Number(production[0].avg) : null,
  };
}

// ── 估算毛利 ─────────────────────────────────────────────────

export interface ProfitEstimate {
  netCents: number;
  feeCents: number;
  aiCents: number;
  grossCents: number;
}

/**
 * 估算毛利 = 淨營業額 − 金流手續費（估算）− AI 成本（估算，換算新台幣）。
 * 只有在訂單讀取成功、且幣別為新台幣時才計算；否則回傳原因。
 */
export function estimateProfit(
  orders: OrdersResult,
  ai: AiCostSummary,
  s: Pick<EstimateSettings, 'feePercent' | 'feeFixedTwd' | 'usdTwd'>,
): { ok: true; value: ProfitEstimate } | { ok: false; reason: string } {
  if (!orders.ok) return { ok: false, reason: '訂單讀取失敗，無法估算' };
  const { summary } = orders;
  if (summary.currencies.length > 1) return { ok: false, reason: `訂單有多種幣別（${summary.currencies.join('、')}），無法合計` };
  if (summary.currencies.length === 1 && summary.currencies[0] !== 'TWD') {
    return { ok: false, reason: `訂單幣別是 ${summary.currencies[0]}，目前只支援以新台幣估算` };
  }
  const feeCents = Math.round(summary.completedCents * (s.feePercent / 100)) + summary.completedCount * Math.round(s.feeFixedTwd * 100);
  const aiCents = Math.round(ai.totalUsd * s.usdTwd * 100);
  return { ok: true, value: { netCents: summary.netCents, feeCents, aiCents, grossCents: summary.netCents - feeCents - aiCents } };
}
