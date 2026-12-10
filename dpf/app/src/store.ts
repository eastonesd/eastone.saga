import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { audit, type Db } from './db.js';
import type { Plan } from './prompts.js';
import { StudioError, getProduct } from './studio.js';
import { WooCommerceClient, WooCommerceError, loadWcCredentials } from './woocommerce.js';

export interface StoreDeps {
  db: Db;
  /** setup.sh 建立的金鑰檔（在 WordPress 磁碟區內） */
  wcKeyFile: string;
  /** WooCommerce 受保護下載資料夾在整合服務容器內的路徑 */
  wcFilesDir: string;
  /** 容器內部連到 WordPress 的網址 */
  wordpressUrl: string;
  /** 整合服務自己的 PDF 存放位置 */
  filesDir: string;
  fetchImpl?: typeof fetch;
}

export interface StoreState {
  connected: boolean;
  /** 管理者瀏覽器可開啟的商店網址（WordPress 的 home_url） */
  storeUrl: string | null;
}

export async function storeState(deps: StoreDeps): Promise<StoreState> {
  const creds = await loadWcCredentials(deps.wcKeyFile);
  return { connected: creds !== null, storeUrl: creds?.store_url.replace(/\/$/, '') ?? null };
}

async function client(deps: StoreDeps): Promise<{ wc: WooCommerceClient; filesUrl: string }> {
  const creds = await loadWcCredentials(deps.wcKeyFile);
  if (!creds) throw new StudioError('尚未建立商店連線。請重新執行 START.bat（會自動完成商店設定）。');
  return { wc: new WooCommerceClient(creds, deps.wordpressUrl, deps.fetchImpl), filesUrl: creds.files_url };
}

const esc = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** 商品頁說明：取自已核准的企劃（定位、內容、章節），只用管理者核准過的內容。 */
export function productDescription(plan: Plan): string {
  const list = (items: string[]) => `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`;
  return [
    `<p>${esc(plan.positioning)}</p>`,
    plan.contents.length ? `<h3>內容包含</h3>${list(plan.contents)}` : '',
    `<h3>章節目錄</h3><ol>${plan.chapters.map((c) => `<li>${esc(c.heading)}</li>`).join('')}</ol>`,
  ].join('\n');
}

export const skuFor = (productId: string) => `aidpf-${productId.replace(/-/g, '').slice(0, 12)}`;

function wcMessage(err: unknown): never {
  if (err instanceof WooCommerceError || err instanceof StudioError) throw new StudioError(err.message);
  throw err;
}

/**
 * 建立或更新商店上的商品草稿。不會自動上架：
 * 新商品一律是草稿；已上架的商品更新內容後維持原狀態。
 * 以 SKU 與已記錄的商品編號確保不會重複建立。
 */
export async function syncStoreDraft(
  deps: StoreDeps,
  productId: string,
  input: { priceTwd: number; blurb: string },
  actor: string,
): Promise<void> {
  const product = await getProduct(deps.db, productId);
  if (!product) throw new StudioError('找不到商品');
  if (!['ready', 'published'].includes(product.status)) throw new StudioError('只有已完成 PDF 的商品可以上架');
  if (!Number.isInteger(input.priceTwd) || input.priceTwd < 1 || input.priceTwd > 1_000_000) {
    throw new StudioError('售價請填 1 以上的整數（新台幣）');
  }
  const blurb = input.blurb.trim();
  if (!blurb) throw new StudioError('請填寫商品簡介');

  const { rows: extra } = await deps.db.query<{ wc_product_id: number | null }>('SELECT wc_product_id FROM products WHERE id = $1', [productId]);
  const { rows: planRows } = await deps.db.query<{ content: Plan }>(
    'SELECT content FROM plans WHERE product_id = $1 AND approved_at IS NOT NULL ORDER BY version DESC LIMIT 1',
    [productId],
  );
  const { rows: fileRows } = await deps.db.query<{ storage_path: string; sha256: string }>(
    `SELECT storage_path, sha256 FROM files WHERE product_id = $1 AND kind = 'pdf' ORDER BY created_at DESC LIMIT 1`,
    [productId],
  );
  if (!planRows[0]) throw new StudioError('找不到已核准的企劃');
  if (!fileRows[0]) throw new StudioError('找不到商品 PDF，請先產生 PDF');

  const { wc, filesUrl } = await client(deps);

  // 把最新 PDF 放進 WooCommerce 受保護的下載資料夾（檔名含雜湊，內容不同就是不同檔案）
  const filename = `${productId.slice(0, 8)}-${fileRows[0].sha256.slice(0, 16)}.pdf`;
  const target = path.join(deps.wcFilesDir, filename);
  try {
    await stat(target);
  } catch {
    try {
      await mkdir(deps.wcFilesDir, { recursive: true });
      await copyFile(path.join(deps.filesDir, fileRows[0].storage_path), target);
      await chmod(target, 0o644);
      const copied = createHash('sha256').update(await readFile(target)).digest('hex');
      if (copied !== fileRows[0].sha256) throw new Error('檔案複製後內容不一致');
    } catch (err) {
      throw new StudioError(`無法把 PDF 放進商店的下載資料夾：${(err as Error).message}。請重新執行 START.bat。`);
    }
  }

  const sku = skuFor(productId);
  const payload = {
    name: product.title,
    sku,
    regular_price: String(input.priceTwd),
    description: productDescription(planRows[0].content),
    short_description: `<p>${esc(blurb)}</p>`,
    downloads: [{ name: `${product.title}.pdf`, file: `${filesUrl}${filename}` }],
    meta_data: [{ key: '_aidpf_product_id', value: productId }],
  };

  let result;
  try {
    let wcId = extra[0]?.wc_product_id ?? null;
    if (wcId && !(await wc.getProduct(wcId))) wcId = null; // 在 WordPress 被刪掉了，重新建立
    if (!wcId) wcId = (await wc.findBySku(sku))?.id ?? null; // 上次建立成功但沒記錄到
    result = wcId ? await wc.updateProduct(wcId, payload) : await wc.createDraft(payload);
  } catch (err) {
    wcMessage(err);
  }

  // 以商店為準：若同一個 WooCommerce 編號還記在別件商品上（例如 WordPress 曾重新安裝），清掉舊的對應
  await deps.db.query(
    'UPDATE products SET wc_product_id = NULL, wc_status = NULL, wc_permalink = NULL WHERE wc_product_id = $1 AND id <> $2',
    [result.id, productId],
  );
  await deps.db.query(
    `UPDATE products SET wc_product_id = $2, wc_status = $3, wc_permalink = $4, price_twd = $5, store_blurb = $6,
       wc_synced_at = now(), updated_at = now() WHERE id = $1`,
    [productId, result.id, result.status, result.permalink, input.priceTwd, blurb],
  );
  await audit(deps.db, { actor, action: 'store_sync', target: productId, detail: { wcProductId: result.id, priceTwd: input.priceTwd } });
}

/** 正式上架：只能由管理者明確操作。 */
export async function publishToStore(deps: StoreDeps, productId: string, actor: string): Promise<void> {
  const { rows } = await deps.db.query<{ status: string; wc_product_id: number | null; price_twd: number | null }>(
    'SELECT status, wc_product_id, price_twd FROM products WHERE id = $1',
    [productId],
  );
  const p = rows[0];
  if (!p) throw new StudioError('找不到商品');
  if (p.status !== 'ready') throw new StudioError('只有「檔案完成」且尚未上架的商品可以上架');
  if (!p.wc_product_id || !p.price_twd) throw new StudioError('請先建立商店草稿並設定售價');
  const { wc } = await client(deps);
  let result;
  try {
    result = await wc.updateProduct(p.wc_product_id, { status: 'publish' });
  } catch (err) {
    wcMessage(err);
  }
  await deps.db.query(
    `UPDATE products SET status = 'published', wc_status = $2, wc_permalink = $3, wc_synced_at = now(), updated_at = now() WHERE id = $1`,
    [productId, result.status, result.permalink],
  );
  await audit(deps.db, { actor, action: 'store_publish', target: productId, detail: { wcProductId: p.wc_product_id, priceTwd: p.price_twd } });
}

/** 下架：商品改回草稿，已購買的顧客仍可下載（WooCommerce 的下載權限不受影響）。 */
export async function unpublishFromStore(deps: StoreDeps, productId: string, actor: string): Promise<void> {
  const { rows } = await deps.db.query<{ status: string; wc_product_id: number | null }>(
    'SELECT status, wc_product_id FROM products WHERE id = $1',
    [productId],
  );
  const p = rows[0];
  if (!p || p.status !== 'published' || !p.wc_product_id) throw new StudioError('只有已上架的商品可以下架');
  const { wc } = await client(deps);
  let result;
  try {
    result = await wc.updateProduct(p.wc_product_id, { status: 'draft' });
  } catch (err) {
    wcMessage(err);
  }
  await deps.db.query(
    `UPDATE products SET status = 'ready', wc_status = $2, wc_synced_at = now(), updated_at = now() WHERE id = $1`,
    [productId, result.status],
  );
  await audit(deps.db, { actor, action: 'store_unpublish', target: productId, detail: { wcProductId: p.wc_product_id } });
}

export function storeCheck(deps: StoreDeps) {
  return async () => {
    const base = { key: 'store', label: '商店 API' };
    const creds = await loadWcCredentials(deps.wcKeyFile);
    if (!creds) return { ...base, level: 'warn' as const, detail: '尚未建立商店連線，請重新執行 START.bat' };
    await new WooCommerceClient(creds, deps.wordpressUrl, deps.fetchImpl).ping();
    return { ...base, level: 'ok' as const, detail: '已連線，可以建立與上架商品' };
  };
}
