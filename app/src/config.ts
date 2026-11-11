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
  /** 空字串 = 尚未設定，AI 功能停用 */
  anthropicApiKey: string;
  aiModel: string;
  /** 模擬模式：不呼叫 API、不花錢，產出內容會標註「模擬」 */
  aiMock: boolean;
  /** 產出檔案（PDF）的存放位置 */
  filesDir: string;
  /** WooCommerce 整合服務金鑰檔（setup.sh 建立，在 WordPress 磁碟區內） */
  wcKeyFile: string;
  /** WooCommerce 受保護下載資料夾（整合服務容器內的路徑） */
  wcFilesDir: string;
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
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() ?? '',
    aiModel: env.AI_MODEL?.trim() || 'claude-sonnet-5-5',
    aiMock: env.AI_MOCK?.trim() === 'true',
    filesDir: env.FILES_DIR?.trim() || '/data/files',
    wcKeyFile: env.WC_KEY_FILE?.trim() || '/wp/wp-content/aidpf-private/wc-api.php',
    wcFilesDir: env.WC_FILES_DIR?.trim() || '/wp/wp-content/uploads/woocommerce_uploads/aidpf',
  };

  if (config.anthropicApiKey && !config.anthropicApiKey.startsWith('sk-ant-')) {
    errors.push('ANTHROPIC_API_KEY 格式不正確（應以 sk-ant- 開頭）');
  }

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
