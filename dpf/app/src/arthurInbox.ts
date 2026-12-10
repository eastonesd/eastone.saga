/**
 * A.R.T.H.U.R. 收件匣：從 LINE 圖文選單送來的商品需求，由這裡領取並建立商品。
 *
 * DPF 跑在使用者電腦的 Docker 裡（只綁 127.0.0.1），雲端連不進來，所以改由這裡每分鐘
 * 主動向 arthur-hub 領取（claim），建立商品、排入 AI 企劃後回報（done），A.R.T.H.U.R. 再推 LINE 通知。
 *
 * 需要 .env：ARTHUR_INBOX_URL、ARTHUR_INBOX_TOKEN（沒設定就不啟動）。
 */
import type { ProductBrief } from './prompts.js';
import { type StudioDeps, createProduct, requestPlan } from './studio.js';

export interface InboxOptions {
  url: string;
  token: string;
  intervalMs?: number;
  log?: (msg: string) => void;
  fetchImpl?: typeof fetch;
}

type InboxItem = { id: string; brief: Partial<ProductBrief> };

const str = (v: unknown, max = 5000) => (typeof v === 'string' ? v : '').slice(0, max);

export function toBrief(raw: Partial<ProductBrief>): ProductBrief {
  const price = Number(raw.target_price_twd);
  return {
    title: str(raw.title, 120).trim(),
    audience: str(raw.audience),
    product_type: str(raw.product_type, 120),
    pain_points: str(raw.pain_points),
    problem: str(raw.problem),
    language: str(raw.language, 10) || 'zh-TW',
    target_price_twd: Number.isFinite(price) && price > 0 ? Math.round(price) : null,
    reference_notes: str(raw.reference_notes, 20000),
    special_requests: str(raw.special_requests),
  };
}

export function startArthurInbox(deps: StudioDeps, opts: InboxOptions) {
  const f = opts.fetchImpl ?? fetch;
  const log = opts.log ?? (() => {});
  const call = async (body: Record<string, unknown>) => {
    const res = await f(opts.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-dpf-token': opts.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const j = (await res.json().catch(() => ({}))) as { error?: string; items?: InboxItem[] };
    if (!res.ok || j.error) throw new Error(`arthur-hub ${res.status} ${j.error ?? ''}`.trim());
    return j;
  };

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const { items = [] } = await call({ action: 'claim' });
      for (const item of items) {
        let productId: string | null = null;
        try {
          productId = await createProduct(deps.db, toBrief(item.brief), 'arthur-line');
          let note = '已排入 AI 企劃';
          if (deps.ai) await requestPlan(deps, productId, 'arthur-line');
          else note = '尚未設定 AI 金鑰，請到後台手動產生企劃';
          await call({ action: 'done', id: item.id, ok: true, product_id: productId, note });
          log(`A.R.T.H.U.R. 收件匣：已建立商品 ${productId}`);
        } catch (e) {
          const note = (e as Error).message.slice(0, 300);
          await call({ action: 'done', id: item.id, ok: false, product_id: productId, note }).catch(() => {});
          log(`A.R.T.H.U.R. 收件匣處理失敗：${note}`);
        }
      }
    } catch (e) {
      log(`A.R.T.H.U.R. 收件匣連線失敗：${(e as Error).message}`);
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(() => void tick(), opts.intervalMs ?? 60_000);
  void tick();
  return { stop: () => clearInterval(timer), tick };
}
