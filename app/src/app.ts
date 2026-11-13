import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { SESSION_COOKIE, SESSION_TTL_MS, createSessionToken, credentialsMatch, verifySessionToken } from './auth.js';
import type { Config } from './config.js';
import { audit, type Db } from './db.js';
import { type Check, converterCheck, overallLevel, postgresCheck, runCheck, wordpressCheck } from './health.js';
import { LoginRateLimiter } from './rateLimit.js';
import { dashboardPage, loginPage, productsPage } from './views.js';
import type { AiClient } from './ai.js';
import { registerStudioRoutes } from './studioRoutes.js';
import { type StoreDeps, storeCheck, storeState } from './store.js';
import { getEstimateSettings, loadAiCosts, loadOrders, parsePeriod, periodRange, saveEstimateSettings } from './operations.js';
import { operationsPage } from './operationsViews.js';
import { StudioError } from './studio.js';
import { html, setFlash, takeFlash } from './studioRoutes.js';
import { BRAND_PATHS, registerBrandRoutes } from './brand.js';
import { registerShopeeRoutes } from './shopee.js';

declare module 'fastify' {
  interface FastifyRequest {
    adminUser?: string;
  }
}

export interface AppDeps {
  config: Config;
  db: Db;
  /** null = 尚未設定 API 金鑰，AI 功能停用 */
  ai: AiClient | null;
  /** 測試用：替換連到 WordPress 的 HTTP 呼叫 */
  fetchImpl?: typeof fetch;
  /** 測試時可替換成假的外部服務檢查 */
  checks?: Array<{ key: string; label: string; check: Check }>;
  logger?: boolean;
}

const PUBLIC_PATHS = new Set(['/healthz', '/login', ...BRAND_PATHS]);

export async function buildApp({ config, db, ai, checks, fetchImpl, logger = true }: AppDeps): Promise<FastifyInstance> {
  const storeDeps: StoreDeps = {
    db, wcKeyFile: config.wcKeyFile, wcFilesDir: config.wcFilesDir, wordpressUrl: config.wordpressUrl, filesDir: config.filesDir, fetchImpl,
  };
  const app = Fastify({ logger, trustProxy: false, bodyLimit: 64 * 1024 });
  await app.register(cookie);
  await app.register(formbody);

  const limiter = new LoginRateLimiter();
  const healthChecks = checks ?? [
    { key: 'postgres', label: 'PostgreSQL', check: postgresCheck(db) },
    { key: 'wordpress', label: 'WordPress + WooCommerce', check: wordpressCheck(config.wordpressUrl) },
    { key: 'converter', label: '轉檔服務', check: converterCheck(config.converterUrl) },
    { key: 'store', label: '商店 API', check: storeCheck(storeDeps) },
  ];

  // 基本安全標頭：禁止嵌入 iframe、禁止猜測檔案類型、只載入本站資源
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  });

  // 除了健康檢查與登入頁，所有頁面都需要登入
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const pathname = req.url.split('?')[0] ?? '';
    if (PUBLIC_PATHS.has(pathname)) return;
    const user = verifySessionToken(req.cookies[SESSION_COOKIE], config.sessionSecret);
    if (!user) {
      if (pathname.startsWith('/api/')) return reply.code(401).send({ error: '需要登入' });
      return reply.redirect('/login');
    }
    req.adminUser = user;
  });

  registerBrandRoutes(app);

  // 給 Docker 健康檢查用：只確認服務與資料庫活著，不洩漏細節
  app.get('/healthz', async (_req, reply) => {
    try {
      await db.query('SELECT 1');
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'down' });
    }
  });

  app.get('/login', async (req, reply) => {
    if (verifySessionToken(req.cookies[SESSION_COOKIE], config.sessionSecret)) return reply.redirect('/');
    return reply.type('text/html; charset=utf-8').send(loginPage());
  });

  app.post<{ Body: { username?: string; password?: string } }>('/login', async (req, reply) => {
    const html = (status: number, error: string) =>
      reply.code(status).type('text/html; charset=utf-8').send(loginPage(error));

    if (limiter.isBlocked(req.ip)) {
      return html(429, '登入失敗次數過多，請 15 分鐘後再試');
    }
    const username = String(req.body?.username ?? '');
    const password = String(req.body?.password ?? '');
    const ok = credentialsMatch(
      { username, password },
      { username: config.adminUsername, password: config.adminPassword },
    );

    if (!ok) {
      limiter.recordFailure(req.ip);
      await audit(db, { actor: username || '(空白)', action: 'login_failed', ip: req.ip });
      return html(401, '帳號或密碼錯誤');
    }

    limiter.reset(req.ip);
    await audit(db, { actor: username, action: 'login', ip: req.ip });
    reply.setCookie(SESSION_COOKIE, createSessionToken(username, config.sessionSecret), {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.secureCookies,
      path: '/',
      maxAge: SESSION_TTL_MS / 1000,
    });
    return reply.redirect('/');
  });

  app.post('/logout', async (req, reply) => {
    await audit(db, { actor: req.adminUser ?? '?', action: 'logout', ip: req.ip });
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.redirect('/login');
  });

  const collectHealth = async () => {
    const results = await Promise.all(healthChecks.map((c) => runCheck(c.key, c.label, c.check)));
    return { overall: overallLevel(results), checks: results };
  };

  app.get('/api/health', async () => collectHealth());

  app.get('/', async (req, reply) => {
    const [{ overall, checks: results }, counts, aiMonth] = await Promise.all([
      collectHealth(),
      db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM products GROUP BY status'),
      // 「本月」以台灣時間計算
      db.query<{ calls: number; failed: number; cost: string; unknown: number; mock: number }>(
        `SELECT count(*)::int AS calls, count(*) FILTER (WHERE NOT ok)::int AS failed,
                COALESCE(sum(cost_usd), 0)::text AS cost,
                count(*) FILTER (WHERE ok AND cost_usd IS NULL)::int AS unknown,
                count(*) FILTER (WHERE mock)::int AS mock
         FROM ai_calls WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei'`,
      ),
    ]);
    const statusCounts = Object.fromEntries(counts.rows.map((r) => [r.status, r.n]));
    const m = aiMonth.rows[0];
    return reply.type('text/html; charset=utf-8').send(
      dashboardPage(req.adminUser ?? '', results, overall, statusCounts, {
        calls: m?.calls ?? 0, failed: m?.failed ?? 0, costUsd: Number(m?.cost ?? 0), unknownCost: m?.unknown ?? 0, mockCalls: m?.mock ?? 0,
      }),
    );
  });

  registerStudioRoutes(app, {
    db,
    ai,
    converterUrl: config.converterUrl,
    filesDir: config.filesDir,
    store: storeDeps,
    aiMode: { enabled: ai !== null, mock: ai?.mock ?? false, model: ai?.model ?? '' },
  });

  registerShopeeRoutes(app, config.converterUrl);

  // ── 營運儀表板（Phase 4）──
  app.get<{ Querystring: { period?: string } }>('/operations', async (req, reply) => {
    const period = parsePeriod(req.query.period);
    const range = periodRange(period);
    const [orders, aiCosts, settings, store] = await Promise.all([
      loadOrders(storeDeps, range), loadAiCosts(db, range), getEstimateSettings(db), storeState(storeDeps),
    ]);
    return html(reply, operationsPage(req.adminUser ?? '', {
      period, orders, ai: aiCosts, settings, storeUrl: store.storeUrl, flash: takeFlash(req, reply),
    }));
  });

  app.post<{ Body: Record<string, string | undefined> }>('/operations/settings', async (req, reply) => {
    try {
      await saveEstimateSettings(db, {
        feePercent: String(req.body?.fee_percent ?? ''), feeFixedTwd: String(req.body?.fee_fixed ?? ''), usdTwd: String(req.body?.usd_twd ?? ''),
      }, req.adminUser ?? '?');
      setFlash(reply, 'ok', '估算參數已儲存。');
    } catch (err) {
      if (!(err instanceof StudioError)) throw err;
      setFlash(reply, 'down', err.message);
    }
    return reply.redirect('/operations');
  });

  app.get('/products', async (req, reply) => {
    const { rows } = await db.query<{ id: string; title: string; status: string; updated_at: Date }>(
      'SELECT id, title, status, updated_at FROM products ORDER BY updated_at DESC LIMIT 200',
    );
    return reply.type('text/html; charset=utf-8').send(productsPage(req.adminUser ?? '', rows));
  });

  return app;
}
