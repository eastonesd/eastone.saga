/** 讀取並驗證環境變數。缺少或不安全的設定會在啟動時直接報錯，而不是執行到一半才出問題。 */

export interface Config {
  port: number;
  databaseUrl: string;
  adminUsername: string;
  adminPassword: string;
  sessionSecret: string;
  wordpressUrl: string;
  converterUrl: string;
  /** 正式環境（HTTPS）才加上 Secure cookie 屬性 */
  secureCookies: boolean;
}

const PLACEHOLDER = /^請改成/;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const errors: string[] = [];

  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) {
      errors.push(`缺少環境變數 ${name}`);
      return '';
    }
    if (PLACEHOLDER.test(value)) errors.push(`${name} 仍是 .env.example 的預設文字，請改成真實值`);
    return value;
  };

  const config: Config = {
    port: Number(env.PORT ?? 3000),
    databaseUrl: required('DATABASE_URL'),
    adminUsername: required('ADMIN_USERNAME'),
    adminPassword: required('ADMIN_PASSWORD'),
    sessionSecret: required('SESSION_SECRET'),
    wordpressUrl: env.WORDPRESS_INTERNAL_URL?.trim() || 'http://wordpress',
    converterUrl: env.CONVERTER_URL?.trim() || 'http://converter:3001',
    secureCookies: env.COOKIE_SECURE === 'true',
  };

  if (config.adminPassword && config.adminPassword.length < 12) {
    errors.push('ADMIN_PASSWORD 至少需要 12 個字元');
  }
  if (config.sessionSecret && config.sessionSecret.length < 32) {
    errors.push('SESSION_SECRET 至少需要 32 個字元（可用 openssl rand -hex 32 產生）');
  }
  if (!Number.isInteger(config.port) || config.port <= 0) {
    errors.push('PORT 必須是正整數');
  }

  if (errors.length > 0) {
    throw new Error(`設定錯誤：\n- ${errors.join('\n- ')}`);
  }
  return config;
}
