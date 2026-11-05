import type { CheckResult, HealthLevel } from './health.js';

/** 所有插入 HTML 的變數都必須經過這個函式。 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export const PRODUCT_STATUSES = [
  { key: 'idea', label: '構想' },
  { key: 'planning', label: '企劃生成中' },
  { key: 'draft', label: '草稿' },
  { key: 'review', label: '待審核' },
  { key: 'approved', label: '審核通過' },
  { key: 'ready', label: '檔案完成' },
  { key: 'published', label: '已上架' },
  { key: 'archived', label: '已封存' },
] as const;

const statusLabel = (key: string) => PRODUCT_STATUSES.find((s) => s.key === key)?.label ?? key;

const LEVEL_TEXT: Record<HealthLevel, string> = { ok: '正常', warn: '需要處理', down: '異常' };

const STYLES = `
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1d1b;--muted:#6b6a65;--line:#e4e2dc;--accent:#2f5d50;
--ok:#2e7d4f;--warn:#a86b00;--down:#b3261e;--font:"Noto Sans TC","PingFang TC","Microsoft JhengHei",system-ui,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#171716;--card:#21211f;--ink:#ecebe6;--muted:#a3a19a;--line:#33332f;
--accent:#7fb8a4;--ok:#6cc58f;--warn:#e0a640;--down:#f08a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 var(--font)}
header{display:flex;align-items:center;gap:24px;padding:14px 24px;border-bottom:1px solid var(--line);background:var(--card);flex-wrap:wrap}
header .brand{font-weight:700;letter-spacing:.02em}header nav{display:flex;gap:16px;flex:1}
header a{color:var(--muted);text-decoration:none}header a.active,header a:hover{color:var(--ink)}
main{max-width:960px;margin:0 auto;padding:28px 16px}h1{font-size:22px;margin:0 0 4px}
.sub{color:var(--muted);margin:0 0 24px}.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px}
.card h2{font-size:15px;margin:0 0 6px;display:flex;justify-content:space-between;gap:8px}
.card p{margin:0;color:var(--muted);font-size:13.5px}.pill{font-size:12px;font-weight:600;padding:1px 8px;border-radius:99px;white-space:nowrap}
.ok{color:var(--ok)}.warn{color:var(--warn)}.down{color:var(--down)}.pill.ok{background:color-mix(in srgb,var(--ok) 14%,transparent)}
.pill.warn{background:color-mix(in srgb,var(--warn) 14%,transparent)}.pill.down{background:color-mix(in srgb,var(--down) 14%,transparent)}
section{margin-top:32px}section h2{font-size:17px;margin:0 0 12px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:10px 14px;border-bottom:1px solid var(--line);font-size:14px}th{color:var(--muted);font-weight:500}
tr:last-child td{border-bottom:0}.num{text-align:right;font-variant-numeric:tabular-nums}
.empty{padding:28px;text-align:center;color:var(--muted);background:var(--card);border:1px dashed var(--line);border-radius:10px}
form.login{max-width:360px;margin:12vh auto;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
label{display:block;font-size:13.5px;color:var(--muted);margin:14px 0 4px}
input{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
button{margin-top:20px;width:100%;padding:10px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
header form button{margin:0;width:auto;padding:4px 12px;background:transparent;color:var(--muted);border:1px solid var(--line)}
.error{color:var(--down);font-size:13.5px;margin:12px 0 0}`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}｜AIDPF</title>
<style>${STYLES}</style></head><body>${body}</body></html>`;
}

function shell(active: 'dashboard' | 'products', username: string, content: string): string {
  const link = (key: string, href: string, text: string) =>
    `<a href="${href}" class="${active === key ? 'active' : ''}">${text}</a>`;
  return `<header><span class="brand">AIDPF</span><nav>${link('dashboard', '/', '總覽')}${link('products', '/products', '商品')}</nav>
<span class="sub" style="margin:0">${escapeHtml(username)}</span>
<form method="post" action="/logout"><button type="submit">登出</button></form></header><main>${content}</main>`;
}

export function loginPage(error?: string): string {
  return page(
    '登入',
    `<form class="login" method="post" action="/login"><h1>AIDPF 管理後台</h1>
<p class="sub">AI 數位商品工廠</p>
<label for="username">帳號</label><input id="username" name="username" autocomplete="username" required>
<label for="password">密碼</label><input id="password" name="password" type="password" autocomplete="current-password" required>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}<button type="submit">登入</button></form>`,
  );
}

export function dashboardPage(
  username: string,
  checks: CheckResult[],
  overall: HealthLevel,
  statusCounts: Record<string, number>,
): string {
  const cards = checks
    .map(
      (c) => `<div class="card"><h2><span>${escapeHtml(c.label)}</span>
<span class="pill ${c.level}">${LEVEL_TEXT[c.level]}</span></h2><p>${escapeHtml(c.detail)}</p></div>`,
    )
    .join('');

  const total = Object.values(statusCounts).reduce((a, b) => a + b, 0);
  const rows = PRODUCT_STATUSES.map(
    (s) => `<tr><td>${s.label}</td><td class="num">${statusCounts[s.key] ?? 0}</td></tr>`,
  ).join('');

  return page(
    '總覽',
    shell(
      'dashboard',
      username,
      `<h1>總覽</h1><p class="sub">系統狀態：<span class="${overall}">${LEVEL_TEXT[overall]}</span></p>
<div class="grid">${cards}</div>
<section><h2>商品進度（共 ${total} 件）</h2>
<table><thead><tr><th>狀態</th><th class="num">件數</th></tr></thead><tbody>${rows}</tbody></table></section>`,
    ),
  );
}

export function productsPage(
  username: string,
  products: Array<{ id: string; title: string; status: string; updated_at: Date }>,
): string {
  const content =
    products.length === 0
      ? `<div class="empty">目前沒有商品。商品企劃與 AI 生成功能將在 Phase 2 開放。</div>`
      : `<table><thead><tr><th>商品名稱</th><th>狀態</th><th>最後更新</th></tr></thead><tbody>${products
          .map(
            (p) => `<tr><td>${escapeHtml(p.title)}</td><td>${escapeHtml(statusLabel(p.status))}</td>
<td>${escapeHtml(p.updated_at.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }))}</td></tr>`,
          )
          .join('')}</tbody></table>`;
  return page('商品', shell('products', username, `<h1>商品</h1><p class="sub">所有商品與目前狀態</p>${content}`));
}
