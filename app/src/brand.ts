/**
 * 東石數位 DPF 的品牌資源與「安裝成 App」（PWA）所需的檔案。
 * 這些路徑不需要登入：瀏覽器在登入前就會讀取圖示與 manifest。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';

export const BRAND = { name: '東石數位 DPF', short: 'DPF', navy: '#060e20', gold: '#f5b43a' };

const ICONS = ['icon-64.png', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable.png'];
export const BRAND_PATHS = ['/manifest.webmanifest', '/sw.js', '/pwa.js', ...ICONS.map((f) => `/icons/${f}`)];

const MANIFEST = {
  name: BRAND.name, short_name: BRAND.short, description: 'AI 數位商品工廠',
  lang: 'zh-Hant-TW', start_url: '/', scope: '/', display: 'standalone',
  background_color: BRAND.navy, theme_color: BRAND.navy,
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icons/icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

// 不快取任何頁面（後台資料要即時），只讓瀏覽器認得這是可安裝的 App
const SW = `self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',(e)=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',()=>{});`;
const PWA_JS = `if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});`;

export function registerBrandRoutes(app: FastifyInstance, publicDir = resolve(process.cwd(), 'public')) {
  const files = new Map<string, Buffer>();
  for (const f of ICONS) {
    try { files.set(f, readFileSync(resolve(publicDir, f))); } catch { /* 缺圖示不影響後台運作 */ }
  }
  app.get('/manifest.webmanifest', async (_req, reply) => reply.type('application/manifest+json').send(JSON.stringify(MANIFEST)));
  app.get('/sw.js', async (_req, reply) => reply.type('text/javascript').header('Cache-Control', 'no-cache').send(SW));
  app.get('/pwa.js', async (_req, reply) => reply.type('text/javascript').send(PWA_JS));
  app.get<{ Params: { file: string } }>('/icons/:file', async (req, reply) => {
    const buf = files.get(req.params.file);
    if (!buf) return reply.code(404).send();
    return reply.type('image/png').header('Cache-Control', 'public, max-age=86400').send(buf);
  });
}
