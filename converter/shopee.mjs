// 蝦皮代讀：用一個保留登入狀態的瀏覽器讀商品頁（蝦皮商品頁要登入才看得到）。
// 登入一律由使用者自己用蝦皮 App 掃 QR 碼完成；這裡不經手帳號密碼。
// 登入狀態存在 /data/shopee（Docker volume），重開機也會保留。
import { rm } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const BROWSER = process.env.CHROMIUM_PATH ?? 'chromium';
const PROFILE = process.env.SHOPEE_PROFILE ?? '/data/shopee';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IMG = (id) => `https://down-tw.img.susercontent.com/file/${id}`;

let browserP = null;
let loginPage = null;
let lastQr = null;     // { png, at, url }

// 同一時間只做一件事，避免多個分頁互相干擾登入狀態
let chain = Promise.resolve();
const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

function getBrowser() {
  if (!browserP) {
    // 容器重建後主機名稱會變，上一個容器留下的鎖檔會讓 Chromium 以為設定檔還在使用中：啟動前先清掉
    browserP = Promise.all(['SingletonLock', 'SingletonSocket', 'SingletonCookie'].map((f) => rm(path.join(PROFILE, f), { force: true }).catch(() => {})))
      .then(() => puppeteer.launch({
      executablePath: BROWSER, headless: true, userDataDir: PROFILE, timeout: 30_000,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled',
        '--lang=zh-TW', '--window-size=1280,900', '--no-first-run', '--no-default-browser-check'],
    })).then((b) => { b.on('disconnected', () => { browserP = null; loginPage = null; }); return b; })
      .catch((e) => { browserP = null; throw e; });
  }
  return browserP;
}

async function newPage() {
  const page = await (await getBrowser()).newPage();
  await page.setUserAgent(UA);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'zh-TW,zh;q=0.9' });
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(() => Object.defineProperty(navigator, 'webdriver', { get: () => undefined }));
  return page;
}

// 蝦皮第一次開啟會先跳「選擇語言」：自動點「繁體中文」（瀏覽器設定檔會記住，之後就不會再跳）
async function pickLanguage(page) {
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button, div[role="button"], a')].find((el) => el.textContent?.trim() === '繁體中文');
    if (!b) return false;
    b.click();
    return true;
  }).catch(() => false);
  if (clicked) await new Promise((r) => setTimeout(r, 2500));
  return clicked;
}

async function open(page, url, wait = 'domcontentloaded') {
  await page.goto(url, { waitUntil: wait, timeout: 45_000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 2500));
  if (await pickLanguage(page)) await page.goto(url, { waitUntil: wait, timeout: 45_000 }).catch(() => {});
}

const blocked = (url) => /\/verify\/|\/buyer\/login/.test(url);

/** 登入狀態：{ loggedIn, username } */
export const status = () => serial(async () => {
  const page = await newPage();
  try {
    await page.goto('https://shopee.tw/robots.txt', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const info = await page.evaluate(async () => {
      const r = await fetch('/api/v4/account/basic/get_account_info', { credentials: 'include' }).catch(() => null);
      return r && r.ok ? r.json().catch(() => null) : null;
    });
    const username = info?.data?.username || '';
    return { loggedIn: Boolean(username), username, qrAt: lastQr?.at ?? null };
  } finally { await page.close().catch(() => {}); }
});

/** 開啟 QR 碼登入頁並截圖（整個登入畫面，QR 碼在裡面） */
export const startLogin = () => serial(async () => {
  if (loginPage) await loginPage.close().catch(() => {});
  loginPage = await newPage();
  await open(loginPage, 'https://shopee.tw/buyer/login/qr?next=https%3A%2F%2Fshopee.tw%2F', 'networkidle2');
  await new Promise((r) => setTimeout(r, 2500));
  const png = Buffer.from(await loginPage.screenshot({ type: 'png' }));
  lastQr = { png, at: new Date().toISOString(), url: loginPage.url() };
  return { url: lastQr.url, blocked: /\/verify\//.test(lastQr.url) };
});

/** 重新截一次登入頁（QR 碼過期會自動換新，掃完會跳轉） */
export const refreshLogin = () => serial(async () => {
  if (!loginPage) return null;
  const png = Buffer.from(await loginPage.screenshot({ type: 'png' }));
  lastQr = { png, at: new Date().toISOString(), url: loginPage.url() };
  return lastQr;
});

export const qrImage = () => lastQr?.png ?? null;

/** 從網址找出 shop_id、item_id（支援短網址轉址後的各種格式） */
export function parseIds(url) {
  const m = url.match(/\/product\/(\d+)\/(\d+)/) || url.match(/-i\.(\d+)\.(\d+)/) || url.match(/shopee\.tw\/[^/?#]+\/(\d+)\/(\d+)/);
  return m ? { shopId: m[1], itemId: m[2] } : null;
}

/** 讀商品：回傳整理過的商品資料（只收頁面上的事實，不做任何推論） */
export const readProduct = (url) => serial(async () => {
  if (!/^https:\/\/(s\.)?shopee\.tw\//.test(url)) throw Object.assign(new Error('只接受蝦皮網址（https://shopee.tw 或 https://s.shopee.tw）'), { status: 400 });
  const page = await newPage();
  try {
    await open(page, url);
    await new Promise((r) => setTimeout(r, 2000));
    const finalUrl = page.url();
    if (blocked(finalUrl)) throw Object.assign(new Error(finalUrl.includes('/verify/') ? '被蝦皮的機器人驗證擋下' : '蝦皮要求登入（請到「蝦皮連線」掃 QR 碼）'), { status: 409 });
    const ids = parseIds(finalUrl);
    if (!ids) throw Object.assign(new Error(`看不出是哪個商品：${finalUrl}`), { status: 400 });
    const r = await page.evaluate(async ({ shopId, itemId }) => {
      const res = await fetch(`/api/v4/pdp/get_pc?item_id=${itemId}&shop_id=${shopId}`, { credentials: 'include' });
      return { status: res.status, body: await res.json().catch(() => null), text: document.body?.innerText?.slice(0, 4000) ?? '' };
    }, ids);
    const d = r.body?.data;
    if (!d?.item) throw Object.assign(new Error(`商品資料讀不到（HTTP ${r.status}${r.body?.error ? `，錯誤 ${r.body.error}` : ''}）`), { status: 502 });
    const it = d.item;
    const imgs = d.product_images?.images ?? it.images ?? [];
    const sold = (r.text.match(/([\d.,]+萬?\+?)\s*已售出/) || [])[1] ?? null;
    return {
      read_at: new Date().toISOString(),
      url: `https://shopee.tw/product/${ids.shopId}/${ids.itemId}`,
      shop_id: ids.shopId, item_id: ids.itemId,
      name: it.title ?? it.name ?? '',
      shop: d.shop_detailed?.name ?? '',
      price: it.price ? it.price / 100000 : null,
      price_min: it.price_min ? it.price_min / 100000 : null,
      price_max: it.price_max ? it.price_max / 100000 : null,
      description: it.description ?? '',
      attributes: (it.attributes ?? []).map((a) => ({ name: a.name, value: a.value })),
      models: (it.models ?? []).map((m) => ({ name: m.name, price: m.price ? m.price / 100000 : null })).slice(0, 30),
      rating: it.item_rating?.rating_star ?? null,
      sold_display: sold,
      images: imgs.slice(0, 12).map(IMG),
    };
  } finally { await page.close().catch(() => {}); }
});
