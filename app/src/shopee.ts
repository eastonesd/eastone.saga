/**
 * 蝦皮連線：讓東石數位用登入過的瀏覽器代讀蝦皮商品頁（帶貨片流程的第一步）。
 * 實際的瀏覽器在轉檔服務（converter）裡；這裡只有後台頁面與轉接。
 * 登入只用蝦皮 App 掃 QR 碼，不經手帳號密碼。
 */
import type { FastifyInstance } from 'fastify';
import { escapeHtml, page, shell } from './views.js';
import { html } from './studioRoutes.js';

export type ShopeeProduct = {
  read_at: string; url: string; name: string; shop: string; price: number | null; price_min: number | null; price_max: number | null;
  description: string; attributes: { name: string; value: string }[]; models: { name: string; price: number | null }[];
  rating: number | null; sold_display: string | null; images: string[];
};

export function shopeeClient(converterUrl: string, fetchImpl: typeof fetch = fetch) {
  const base = converterUrl.replace(/\/$/, '');
  const call = async <T>(path: string, init: RequestInit = {}, timeoutMs = 90_000): Promise<T> => {
    const res = await fetchImpl(`${base}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const j = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(j.error || `轉檔服務回應 ${res.status}`);
    return j;
  };
  return {
    status: () => call<{ loggedIn: boolean; username: string; qrAt: string | null }>('/shopee/status', {}, 45_000),
    startLogin: () => call<{ url: string; blocked: boolean }>('/shopee/login', { method: 'POST' }),
    refreshLogin: () => call<{ ok: boolean }>('/shopee/login/refresh', { method: 'POST' }),
    qr: async () => { const r = await fetchImpl(`${base}/shopee/qr.png`, { signal: AbortSignal.timeout(15_000) }); return r.ok ? Buffer.from(await r.arrayBuffer()) : null; },
    read: (url: string) => call<ShopeeProduct>('/shopee/read', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) }),
  };
}

const money = (n: number | null) => (n == null ? '—' : `NT$${Math.round(n).toLocaleString('zh-TW')}`);

function productCard(p: ShopeeProduct): string {
  const attrs = p.attributes.map((a) => `<tr><th>${escapeHtml(a.name)}</th><td>${escapeHtml(a.value)}</td></tr>`).join('');
  const imgs = p.images.map((u) => `<li>${escapeHtml(u)}</li>`).join('');
  return `<section><h2>讀取結果</h2><table>
<tr><th>商品</th><td>${escapeHtml(p.name)}</td></tr><tr><th>賣場</th><td>${escapeHtml(p.shop)}</td></tr>
<tr><th>價格</th><td>${p.price_min !== p.price_max ? `${money(p.price_min)}～${money(p.price_max)}` : money(p.price)}</td></tr>
<tr><th>評分／已售</th><td>${p.rating ? p.rating.toFixed(1) : '—'}／${escapeHtml(p.sold_display ?? '—')}</td></tr>${attrs}
<tr><th>商品圖</th><td>${p.images.length} 張<ul>${imgs}</ul></td></tr></table>
<h2 style="margin-top:20px">商品說明</h2><div class="card"><p style="white-space:pre-wrap">${escapeHtml(p.description)}</p></div></section>`;
}

export function registerShopeeRoutes(app: FastifyInstance, converterUrl: string) {
  const shopee = shopeeClient(converterUrl);

  app.get<{ Querystring: { qr?: string } }>('/shopee', async (req, reply) => {
    let st: { loggedIn: boolean; username: string } | null = null, err = '';
    try { st = await shopee.status(); } catch (e) { err = (e as Error).message; }
    const waiting = req.query.qr === '1' && !st?.loggedIn;
    if (waiting) await shopee.refreshLogin().catch(() => {});
    const head = st?.loggedIn
      ? `<div class="notice ok">已登入蝦皮：<b>${escapeHtml(st.username)}</b>。東石數位可以代讀商品頁了。</div>`
      : err ? `<div class="notice down">轉檔服務連不上：${escapeHtml(err)}</div>`
      : `<div class="notice warn">尚未登入蝦皮。按下「QR 碼登入」，再用手機的蝦皮 App 掃描畫面上的 QR 碼。</div>`;
    const qr = waiting ? `<section><h2>用蝦皮 App 掃描</h2><p class="sub">蝦皮 App 首頁最上方搜尋列旁的「掃描」圖示（找不到的話，搜尋列裡的相機圖示通常也能掃）。畫面每 5 秒自動更新；QR 碼過期就再按一次「QR 碼登入」。</p>
<img src="/shopee/qr.png?t=${Date.now()}" alt="蝦皮登入畫面" style="max-width:100%;border-radius:10px;border:1px solid var(--line)"></section>` : '';
    const body = `<h1>蝦皮連線</h1><p class="sub">帶貨片流程：東石數位用這個登入狀態讀蝦皮商品頁，再交給 A.R.T.H.U.R. 寫腳本、東石影音做影片。</p>${head}
<div class="actions"><form method="post" action="/shopee/login"><button class="btn${st?.loggedIn ? ' ghost' : ''}" type="submit">QR 碼登入</button></form></div>${qr}
<section><h2>試讀商品</h2><form method="post" action="/shopee/read"><label for="u">蝦皮商品網址（短網址也可以）</label>
<input id="u" name="url" placeholder="https://s.shopee.tw/…" required><button class="btn" type="submit" style="margin-top:12px">讀取</button></form></section>`;
    return html(reply, page('蝦皮連線', shell('shopee', req.adminUser ?? '', body), { refreshSeconds: waiting ? 5 : undefined }));
  });

  app.post('/shopee/login', async (_req, reply) => {
    try { await shopee.startLogin(); } catch { /* 頁面上會顯示狀態 */ }
    return reply.redirect('/shopee?qr=1');
  });

  app.get('/shopee/qr.png', async (_req, reply) => {
    const png = await shopee.qr().catch(() => null);
    if (!png) return reply.code(404).send('no image');
    return reply.type('image/png').header('Cache-Control', 'no-store').send(png);
  });

  app.post<{ Body: { url?: string } }>('/shopee/read', async (req, reply) => {
    const url = String(req.body?.url ?? '').trim();
    let out = '';
    try { out = productCard(await shopee.read(url)); }
    catch (e) { out = `<div class="notice down">讀取失敗：${escapeHtml((e as Error).message)}</div>`; }
    const body = `<h1>蝦皮連線</h1><p class="sub">${escapeHtml(url)}</p>${out}<div class="actions"><a class="btn ghost" href="/shopee">← 回蝦皮連線</a></div>`;
    return html(reply, page('試讀商品', shell('shopee', req.adminUser ?? '', body)));
  });
}
