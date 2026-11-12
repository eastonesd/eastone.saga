import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** setup.sh 建立的整合服務專用金鑰（存在 WordPress 的私有資料夾，不經過 .env） */
export interface WcCredentials {
  consumer_key: string;
  consumer_secret: string;
  /** WordPress 的 home_url，OAuth 簽章必須用它，而不是容器內部網址 */
  store_url: string;
  /** 受保護下載資料夾的公開網址前綴 */
  files_url: string;
}

export async function loadWcCredentials(file: string): Promise<WcCredentials | null> {
  try {
    const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
    const data = JSON.parse(lines[1] ?? '') as Partial<WcCredentials>;
    if (!data.consumer_key?.startsWith('ck_') || !data.consumer_secret?.startsWith('cs_') || !data.store_url || !data.files_url) return null;
    return data as WcCredentials;
  } catch {
    return null;
  }
}

/** RFC 3986 編碼（與 WooCommerce 的 wc_rest_urlencode_rfc3986 相同） */
const rfc3986 = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * WooCommerce 在 HTTP（非 HTTPS）連線時要求 OAuth 1.0a 單腿簽章。
 * 簽章基底字串依 WooCommerce WC_REST_Authentication::check_oauth_signature 的算法：
 *   METHOD & rawurlencode(home_url + 路徑) & 排序後的 key%3Dvalue 以 %26 串接
 * 回傳要附加在網址上的完整查詢參數。
 */
export function oauthQuery(
  method: string,
  creds: Pick<WcCredentials, 'consumer_key' | 'consumer_secret' | 'store_url'>,
  path: string,
  query: Record<string, string> = {},
  now = Date.now(),
  nonce = randomBytes(16).toString('hex'),
): Record<string, string> {
  const params: Record<string, string> = {
    ...query,
    oauth_consumer_key: creds.consumer_key,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA256',
    oauth_timestamp: String(Math.floor(now / 1000)),
  };
  const normalized = Object.keys(params)
    .sort()
    .map((k) => `${rfc3986(k)}%3D${rfc3986(params[k]!)}`)
    .join('%26');
  const baseUri = rfc3986(`${creds.store_url.replace(/\/$/, '')}${path}`);
  const toSign = `${method.toUpperCase()}&${baseUri}&${normalized}`;
  const signature = createHmac('sha256', `${creds.consumer_secret}&`).update(toSign).digest('base64');
  return { ...params, oauth_signature: signature };
}

export class WooCommerceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface WcProduct {
  id: number;
  status: string;
  permalink: string;
  sku: string;
  regular_price: string;
}

export interface WcProductInput {
  name: string;
  sku: string;
  regular_price: string;
  description: string;
  short_description: string;
  downloads: Array<{ name: string; file: string }>;
  meta_data?: Array<{ key: string; value: string }>;
}

/** 營運儀表板用到的訂單欄位（WooCommerce REST v3） */
export interface WcOrder {
  id: number;
  number: string;
  status: string;
  currency: string;
  /** 訂單總額，字串（例如 "590.00"） */
  total: string;
  date_created_gmt: string | null;
  payment_method_title: string;
  line_items: Array<{ product_id: number; name: string; quantity: number; total: string }>;
  /** 退款紀錄，金額為負數字串（例如 "-590.00"） */
  refunds: Array<{ id: number; total: string }>;
}

export class WooCommerceClient {
  constructor(
    private readonly creds: WcCredentials,
    /** 容器內部連到 WordPress 的網址（例如 http://wordpress） */
    private readonly internalUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown, query: Record<string, string> = {}): Promise<T> {
    const restPath = `/wp-json/wc/v3${path}`;
    const qs = new URLSearchParams(oauthQuery(method, this.creds, restPath, query)).toString();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.internalUrl.replace(/\/$/, '')}${restPath}?${qs}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new WooCommerceError('無法連線到 WordPress 商店，請確認服務已啟動', 0);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON（例如 PHP 錯誤頁） */
    }
    if (!res.ok) {
      const err = data as { code?: string; message?: string } | null;
      const message =
        res.status === 401 ? '商店 API 驗證失敗（金鑰無效或已被刪除），請重新執行 START.bat' : err?.message ?? text.slice(0, 200);
      throw new WooCommerceError(`WooCommerce：${message}`, res.status, err?.code);
    }
    return data as T;
  }

  async findBySku(sku: string): Promise<WcProduct | null> {
    const list = await this.request<WcProduct[]>('GET', '/products', undefined, { sku, status: 'any' });
    return list.find((p) => p.sku === sku) ?? null;
  }

  async getProduct(id: number): Promise<WcProduct | null> {
    try {
      return await this.request<WcProduct>('GET', `/products/${id}`);
    } catch (err) {
      if (err instanceof WooCommerceError && err.status === 404) return null;
      throw err;
    }
  }

  /** 建立草稿。數位商品：虛擬、可下載、無下載次數與期限限制。 */
  createDraft(input: WcProductInput): Promise<WcProduct> {
    return this.request<WcProduct>('POST', '/products', {
      ...input, type: 'simple', status: 'draft', virtual: true, downloadable: true, download_limit: -1, download_expiry: -1,
    });
  }

  updateProduct(id: number, input: Partial<WcProductInput> & { status?: 'draft' | 'publish' }): Promise<WcProduct> {
    return this.request<WcProduct>('PUT', `/products/${id}`, input);
  }

  /**
   * 讀取訂單（所有狀態），自動分頁。after／before 為 UTC 時間（ISO 格式）。
   * 超過 maxPages 頁會回傳 truncated: true，由畫面明確提示，不會默默少算。
   */
  async listOrders(range: { after?: string; before?: string } = {}, maxPages = 50): Promise<{ orders: WcOrder[]; truncated: boolean }> {
    const perPage = 100;
    const orders: WcOrder[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const query: Record<string, string> = { status: 'any', per_page: String(perPage), page: String(page), orderby: 'date', order: 'desc' };
      if (range.after || range.before) query.dates_are_gmt = 'true';
      if (range.after) query.after = range.after;
      if (range.before) query.before = range.before;
      const batch = await this.request<WcOrder[]>('GET', '/orders', undefined, query);
      if (!Array.isArray(batch)) throw new WooCommerceError('WooCommerce：訂單資料格式不正確', 200);
      orders.push(...batch);
      if (batch.length < perPage) return { orders, truncated: false };
    }
    return { orders, truncated: true };
  }

  /** 連線檢查：讀一筆商品 */
  async ping(): Promise<void> {
    await this.request('GET', '/products', undefined, { per_page: '1' });
  }
}
