/**
 * Telegram Mini App initData validation (AC-1, AC-2).
 *
 * Implements the Telegram spec: HMAC-SHA256 keyed with
 * HMAC_SHA256(key="WebAppData", data=bot_token) over the sorted
 * data_check_string; hash equality via timing-safe compare plus auth_date
 * freshness. The bot token MUST come from TELEGRAM_BOT_TOKEN env — never hardcoded.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export type InitDataFailure =
  | 'missing'
  | 'malformed'
  | 'tampered'
  | 'expired';

export interface InitDataResult {
  ok: boolean;
  reason?: InitDataFailure;
  user?: { id: number; firstName?: string; username?: string };
  authDate?: number;
}

export interface ValidateOptions {
  /** Max age of auth_date in seconds (default 24h). */
  maxAgeSeconds?: number;
  /** Override "now" (epoch ms) for tests. */
  nowMs?: number;
}

export function validateInitData(
  initData: string | null | undefined,
  botToken: string,
  options: ValidateOptions = {},
): InitDataResult {
  if (!botToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  }
  if (typeof initData !== 'string' || initData.length === 0) {
    return { ok: false, reason: 'missing' };
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { ok: false, reason: 'malformed' };

  const authDateStr = params.get('auth_date');
  const authDate = authDateStr ? Number.parseInt(authDateStr, 10) : Number.NaN;
  if (!Number.isFinite(authDate)) return { ok: false, reason: 'malformed' };

  // data_check_string: all fields except hash (and signature), sorted, key=value, newline-joined.
  const dataCheckString = [...params.entries()]
    .filter(([k]) => k !== 'hash' && k !== 'signature')
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'tampered' };
  }

  const maxAgeSeconds = options.maxAgeSeconds ?? 24 * 60 * 60;
  const nowSec = (options.nowMs ?? Date.now()) / 1000;
  if (nowSec - authDate > maxAgeSeconds) {
    return { ok: false, reason: 'expired' };
  }

  let user: InitDataResult['user'];
  const rawUser = params.get('user');
  if (rawUser) {
    try {
      const parsed = JSON.parse(rawUser) as { id?: number; first_name?: string; username?: string };
      if (typeof parsed.id === 'number') {
        user = { id: parsed.id, firstName: parsed.first_name, username: parsed.username };
      }
    } catch {
      return { ok: false, reason: 'malformed' };
    }
  }

  return { ok: true, user, authDate };
}
