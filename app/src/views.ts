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
  { key: 'planning', label: '企劃中' },
  { key: 'draft', label: '草稿' },
  { key: 'review', label: '待審核' },
  { key: 'approved', label: '審核通過' },
  { key: 'ready', label: '檔案完成' },
  { key: 'published', label: '已上架' },
  { key: 'archived', label: '已封存' },
] as const;

export const statusLabel = (key: string) => PRODUCT_STATUSES.find((s) => s.key === key)?.label ?? key;

const LEVEL_TEXT: Record<HealthLevel, string> = { ok: '正常', warn: '需要處理', down: '異常' };

const STYLES = `
:root{color-scheme:dark;--bg:#060e20;--card:#0c1730;--ink:#efe9da;--muted:#9aa6bd;--line:rgba(245,180,58,.22);--accent:#f5b43a;
--on-accent:#0a1226;--ok:#6cc58f;--warn:#f5b43a;--down:#f08a80;--font:"Noto Sans TC","PingFang TC","Microsoft JhengHei",system-ui,sans-serif}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 600px at 50% -200px,#13285a 0%,var(--bg) 60%) fixed,var(--bg);color:var(--ink);font:15px/1.6 var(--font)}
header{display:flex;align-items:center;gap:24px;padding:14px 24px;border-bottom:1px solid var(--line);background:var(--card);flex-wrap:wrap}
header .brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:.04em;color:var(--accent)}header .brand img{width:34px;height:34px;border-radius:50%;box-shadow:0 0 0 1px var(--line)}header nav{display:flex;gap:16px;flex:1}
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
form.login{max-width:360px;margin:10vh auto;text-align:left;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
label{display:block;font-size:13.5px;color:var(--muted);margin:14px 0 4px}
input{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
button{margin-top:20px;width:100%;padding:10px;border:0;border-radius:8px;background:var(--accent);color:var(--on-accent);font:inherit;font-weight:600;cursor:pointer}
header form button{margin:0;width:auto;padding:4px 12px;background:transparent;color:var(--muted);border:1px solid var(--line)}
.error{color:var(--down);font-size:13.5px;margin:12px 0 0}
textarea,select{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit;line-height:1.6}
textarea{min-height:90px;resize:vertical}textarea.tall{min-height:420px;font-family:ui-monospace,Consolas,monospace;font-size:13.5px}
.btn{display:inline-block;width:auto;margin:0;padding:8px 16px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);font:inherit;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer}
.btn.ghost{background:transparent;color:var(--accent)}.btn.danger{background:transparent;color:var(--down);border-color:var(--down)}
.btn.small{padding:4px 10px;font-size:13px}.actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:16px 0}
.actions form{margin:0}.row{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.notice{padding:12px 16px;border-radius:10px;margin:0 0 20px;font-size:14px;border:1px solid var(--line);background:var(--card)}
.notice.warn{border-color:var(--warn)}.notice.down{border-color:var(--down)}.notice.ok{border-color:var(--ok)}
.notice.info{border-color:var(--accent)}.muted{color:var(--muted)}.small{font-size:13px}
.formgrid{display:grid;gap:0 16px;grid-template-columns:repeat(auto-fit,minmax(280px,1fr))}
.hint{font-size:12.5px;color:var(--muted);margin:4px 0 0}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:10px 0}
summary{cursor:pointer;font-weight:600}dl{margin:8px 0 0;display:grid;grid-template-columns:140px 1fr;gap:6px 12px;font-size:14px}
dt{color:var(--muted)}dd{margin:0;white-space:pre-wrap}
.md{font-size:15px;line-height:1.8}.md h1{font-size:24px}.md h2{font-size:19px;border-bottom:1px solid var(--line);padding-bottom:4px;margin-top:32px}
.md h3{font-size:16px;color:var(--accent)}.md blockquote{margin:12px 0;padding:8px 14px;border-left:3px solid var(--accent);background:var(--bg)}
.md table{margin:12px 0}.md code{background:var(--bg);padding:0 4px;border-radius:4px}
.plan ul{margin:4px 0;padding-left:1.3em}.plan h3{font-size:15px;margin:18px 0 4px}
.card.plan p,.plan p{color:var(--ink);font-size:14.5px;margin:0}main a:not(.btn){color:var(--accent)}
.login-logo{display:block;width:112px;height:112px;margin:0 auto 14px;border-radius:50%;box-shadow:0 0 0 1px var(--line),0 0 40px rgba(245,180,58,.18)}
form.login h1{text-align:center;color:var(--accent)}form.login .sub{text-align:center}
.copytext{margin-top:10px;min-height:0;font-size:14px;line-height:1.7;resize:vertical;cursor:text}
details.inner{background:var(--bg);margin:8px 0;padding:8px 12px}details.inner ul{margin:6px 0 0;padding-left:1.3em}
.kpis{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr))}.kpi{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.kpi .v{font-size:22px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:2px}.kpi .l{font-size:13px;color:var(--muted)}.kpi .s{font-size:12px;color:var(--muted);margin-top:2px}
.tag{font-size:11.5px;font-weight:600;padding:1px 7px;border-radius:6px;border:1px solid;white-space:nowrap}.tag.real{color:var(--ok);border-color:var(--ok)}.tag.est{color:var(--warn);border-color:var(--warn)}
.inline{display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap}.inline>div{flex:1;min-width:150px}.inline label{margin-top:0}
@media (max-width:600px){dl{grid-template-columns:1fr}main{padding:20px 14px}}`;

export function page(title: string, body: string, opts: { refreshSeconds?: number } = {}): string {
  const refresh = opts.refreshSeconds ? `<meta http-equiv="refresh" content="${opts.refreshSeconds}">` : '';
  return `<!doctype html><html lang="zh-Hant-TW"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${escapeHtml(title)}｜東石數位 DPF</title>
<meta name="theme-color" content="#060e20"><link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icons/icon-64.png"><link rel="apple-touch-icon" href="/icons/icon-180.png"><script src="/pwa.js" defer></script><script src="/ui.js" defer></script>
<style>${STYLES}</style></head><body>${body}</body></html>`;
}

export function shell(active: 'dashboard' | 'products' | 'operations' | 'shopee', username: string, content: string): string {
  const link = (key: string, href: string, text: string) =>
    `<a href="${href}" class="${active === key ? 'active' : ''}">${text}</a>`;
  return `<header><a class="brand" href="/"><img src="/icons/icon-64.png" alt="">東石數位 DPF</a><nav>${link('dashboard', '/', '總覽')}${link('products', '/products', '商品')}${link('operations', '/operations', '營運')}${link('shopee', '/shopee', '蝦皮連線')}</nav>
<span class="sub" style="margin:0">${escapeHtml(username)}</span>
<form method="post" action="/logout"><button type="submit">登出</button></form></header><main>${content}</main>`;
}

export function loginPage(error?: string): string {
  return page(
    '登入',
    `<form class="login" method="post" action="/login"><img class="login-logo" src="/icons/icon-192.png" alt=""><h1>東石數位 DPF</h1>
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
  aiMonth: { calls: number; failed: number; costUsd: number; unknownCost: number; mockCalls: number },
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
<table><thead><tr><th>狀態</th><th class="num">件數</th></tr></thead><tbody>${rows}</tbody></table></section>
<section><h2>本月 AI 使用</h2>
<table><tbody>
<tr><td>AI 呼叫次數</td><td class="num">${aiMonth.calls}（失敗 ${aiMonth.failed}${aiMonth.mockCalls ? `，模擬 ${aiMonth.mockCalls}` : ''}）</td></tr>
<tr><td>估算成本</td><td class="num">${formatUsd(aiMonth.costUsd)}${aiMonth.unknownCost ? `（另有 ${aiMonth.unknownCost} 次無法估算）` : ''}</td></tr>
</tbody></table>
<p class="hint">成本依官方牌價與實際 token 用量估算，實際金額以 Anthropic Console 帳單為準。</p></section>`,
    ),
  );
}

export const formatUsd = (v: number | string | null | undefined): string =>
  v === null || v === undefined ? '無法估算' : `US$${Number(v).toFixed(4)}`;

export function productsPage(
  username: string,
  products: Array<{ id: string; title: string; status: string; updated_at: Date }>,
): string {
  const content =
    products.length === 0
      ? `<div class="empty">目前沒有商品。按「新增商品企劃」開始第一件商品。</div>`
      : `<table><thead><tr><th>商品名稱</th><th>狀態</th><th>最後更新</th></tr></thead><tbody>${products
          .map(
            (p) => `<tr><td><a href="/products/${escapeHtml(p.id)}">${escapeHtml(p.title)}</a></td><td>${escapeHtml(statusLabel(p.status))}</td>
<td>${escapeHtml(formatTime(p.updated_at))}</td></tr>`,
          )
          .join('')}</tbody></table>`;
  return page(
    '商品',
    shell(
      'products',
      username,
      `<div class="row"><div><h1>商品</h1><p class="sub">所有商品與目前狀態</p></div>
<a class="btn" href="/products/new">新增商品企劃</a></div>${content}`,
    ),
  );
}

export const formatTime = (d: Date): string => d.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });
