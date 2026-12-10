import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** 登入工作階段的有效時間：12 小時 */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const SESSION_COOKIE = 'aidpf_session';

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/** 以固定時間比較帳號密碼，避免透過回應時間猜測內容。 */
export function credentialsMatch(
  given: { username: string; password: string },
  expected: { username: string; password: string },
): boolean {
  const userOk = timingSafeEqual(sha256(given.username), sha256(expected.username));
  const passOk = timingSafeEqual(sha256(given.password), sha256(expected.password));
  return userOk && passOk;
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/** 產生簽章後的工作階段字串：`<使用者>.<到期時間>.<簽章>` */
export function createSessionToken(username: string, secret: string, now = Date.now()): string {
  const payload = `${Buffer.from(username, 'utf8').toString('base64url')}.${now + SESSION_TTL_MS}`;
  return `${payload}.${sign(payload, secret)}`;
}

/** 驗證工作階段字串；有效時回傳使用者名稱，否則回傳 null。 */
export function verifySessionToken(token: string | undefined, secret: string, now = Date.now()): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [userPart, expiresPart, signature] = parts as [string, string, string];

  const expected = Buffer.from(sign(`${userPart}.${expiresPart}`, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  const expiresAt = Number(expiresPart);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;

  return Buffer.from(userPart, 'base64url').toString('utf8');
}
