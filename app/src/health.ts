import type { Db } from './db.js';

export type HealthLevel = 'ok' | 'warn' | 'down';

export interface CheckResult {
  key: string;
  label: string;
  level: HealthLevel;
  detail: string;
  ms: number;
}

export type Check = () => Promise<Omit<CheckResult, 'ms'>>;

const TIMEOUT_MS = 4000;

/** 執行單一檢查並計時；任何例外都轉成 down，不讓單一服務拖垮整個頁面。 */
export async function runCheck(key: string, label: string, check: Check): Promise<CheckResult> {
  const started = performance.now();
  try {
    const result = await check();
    return { ...result, ms: Math.round(performance.now() - started) };
  } catch (err) {
    const e = err as Error;
    const message =
      e.name === 'TimeoutError'
        ? `${TIMEOUT_MS / 1000} 秒內無回應`
        : e.message === 'fetch failed'
          ? '無法連線，服務可能尚未啟動'
          : e.message;
    return { key, label, level: 'down', detail: message, ms: Math.round(performance.now() - started) };
  }
}

export function overallLevel(results: CheckResult[]): HealthLevel {
  if (results.some((r) => r.level === 'down')) return 'down';
  if (results.some((r) => r.level === 'warn')) return 'warn';
  return 'ok';
}

export function postgresCheck(db: Db): Check {
  return async () => {
    const { rows } = await db.query<{ version: string; migrations: string }>(
      `SELECT current_setting('server_version') AS version,
              (SELECT count(*) FROM schema_migrations)::text AS migrations`,
    );
    const row = rows[0];
    return {
      key: 'postgres',
      label: 'PostgreSQL',
      level: 'ok',
      detail: `版本 ${row?.version}，已套用 ${row?.migrations} 個資料庫遷移`,
    };
  };
}

export function wordpressCheck(baseUrl: string, fetchImpl: typeof fetch = fetch): Check {
  return async () => {
    const base = { key: 'wordpress', label: 'WordPress + WooCommerce' };
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/wp-json/`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location') ?? '';
      if (location.includes('install.php')) {
        return { ...base, level: 'warn', detail: 'WordPress 尚未安裝，請執行 docker compose run --rm wp-setup' };
      }
      return { ...base, level: 'warn', detail: `REST API 被重新導向到 ${location}` };
    }
    if (!res.ok) return { ...base, level: 'down', detail: `REST API 回應 HTTP ${res.status}` };

    const body = (await res.json()) as { namespaces?: string[] };
    const namespaces = body.namespaces ?? [];
    if (!namespaces.includes('wc/v3')) {
      return { ...base, level: 'warn', detail: 'WordPress 正常，但 WooCommerce 尚未啟用，請執行 wp-setup' };
    }
    return { ...base, level: 'ok', detail: 'WordPress 正常，WooCommerce REST API（wc/v3）已啟用' };
  };
}

export function converterCheck(baseUrl: string, fetchImpl: typeof fetch = fetch): Check {
  return async () => {
    const base = { key: 'converter', label: '轉檔服務' };
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = (await res.json().catch(() => ({}))) as { chromium?: string | null; cjkFont?: boolean };

    if (!body.chromium) return { ...base, level: 'down', detail: '找不到 Chromium，無法產生 PDF' };
    if (!body.cjkFont) return { ...base, level: 'down', detail: `${body.chromium}，但缺少繁體中文字型` };
    if (!res.ok) return { ...base, level: 'down', detail: `回應 HTTP ${res.status}` };
    return { ...base, level: 'ok', detail: `${body.chromium}，繁體中文字型已就緒` };
  };
}
