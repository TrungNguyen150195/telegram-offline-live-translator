/** AC-1 / AC-2: server-side initData validation (HMAC-SHA256 vs bot token). */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { validateInitData } from '../src/server/validateInitData';

const BOT_TOKEN = '12345:TEST-TOKEN';

function sign(fields: Record<string, string>, token = BOT_TOKEN): string {
  const params = new URLSearchParams(fields);
  const dataCheckString = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = createHmac('sha256', secret).update(dataCheckString).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

const NOW = 1_700_000_000_000;
const FIELDS = () => ({
  auth_date: String(Math.floor(NOW / 1000)),
  query_id: 'AAF',
  user: JSON.stringify({ id: 42, first_name: 'Ann', username: 'ann' }),
});

describe('validateInitData', () => {
  it('accepts a correctly signed request (AC-1)', () => {
    const result = validateInitData(sign(FIELDS()), BOT_TOKEN, { nowMs: NOW });
    expect(result.ok).toBe(true);
    expect(result.user?.id).toBe(42);
    expect(result.user?.username).toBe('ann');
  });

  it('rejects tampered payloads (field changed after signing, AC-2)', () => {
    const tampered = sign(FIELDS()).replace('ann', 'mallory');
    expect(validateInitData(tampered, BOT_TOKEN, { nowMs: NOW })).toEqual({ ok: false, reason: 'tampered' });
  });

  it('rejects signatures computed with a different bot token', () => {
    const wrongToken = sign(FIELDS(), '999:OTHER');
    expect(validateInitData(wrongToken, BOT_TOKEN, { nowMs: NOW }).reason).toBe('tampered');
  });

  it('rejects missing initData (AC-2)', () => {
    expect(validateInitData(null, BOT_TOKEN).reason).toBe('missing');
    expect(validateInitData('', BOT_TOKEN).reason).toBe('missing');
    expect(validateInitData(undefined, BOT_TOKEN).reason).toBe('missing');
  });

  it('rejects payloads without a hash (AC-2)', () => {
    expect(validateInitData('auth_date=123&query_id=X', BOT_TOKEN).reason).toBe('malformed');
  });

  it('rejects expired auth_date (AC-2)', () => {
    const stale = { ...FIELDS(), auth_date: String(Math.floor(NOW / 1000) - 60 * 60 * 25) };
    expect(validateInitData(sign(stale), BOT_TOKEN, { nowMs: NOW }).reason).toBe('expired');
  });

  it('honours a custom max age', () => {
    const fields = { ...FIELDS(), auth_date: String(Math.floor(NOW / 1000) - 120) };
    expect(validateInitData(sign(fields), BOT_TOKEN, { nowMs: NOW, maxAgeSeconds: 60 }).reason).toBe('expired');
    expect(validateInitData(sign(fields), BOT_TOKEN, { nowMs: NOW, maxAgeSeconds: 3600 }).ok).toBe(true);
  });

  it('never accepts unsigned or forwarded requests (non-regression)', () => {
    const fields = FIELDS();
    const unsigned = new URLSearchParams(fields).toString();
    expect(validateInitData(unsigned, BOT_TOKEN, { nowMs: NOW }).reason).toBe('malformed');
  });
});
