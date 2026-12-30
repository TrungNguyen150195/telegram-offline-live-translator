/**
 * Client-side session authentication against the backend (AC-1, AC-2).
 * initData is validated server-side (HMAC-SHA256 vs bot token); the client
 * only surfaces the outcome. A 401 maps to the explicit
 * "session invalid — reopen from Telegram" state.
 */
export type AuthOutcome =
  | { state: 'valid'; userId: number | null }
  | { state: 'invalid'; reason: 'missing' | 'tampered' | 'expired' | 'malformed' | 'unreachable' };

const FAILURE_REASONS = ['missing', 'tampered', 'expired', 'malformed'] as const;
type FailureReason = (typeof FAILURE_REASONS)[number];

export async function authenticateSession(
  initData: string,
  fetchFn: typeof fetch = fetch,
  endpoint = '/api/validate',
): Promise<AuthOutcome> {
  if (!initData) return { state: 'invalid', reason: 'missing' };
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData }),
    });
    if (res.status === 401) {
      const body = (await res.json().catch(() => ({}))) as { reason?: string };
      const reason: FailureReason = FAILURE_REASONS.includes(body.reason as FailureReason)
        ? (body.reason as FailureReason)
        : 'malformed';
      return { state: 'invalid', reason };
    }
    if (!res.ok) return { state: 'invalid', reason: 'unreachable' };
    const body = (await res.json()) as { user?: { id?: number } | null };
    return { state: 'valid', userId: body.user?.id ?? null };
  } catch {
    return { state: 'invalid', reason: 'unreachable' };
  }
}

/** Guard used before serving any gated content (AC-2). */
export function assertAuthenticated(outcome: AuthOutcome): void {
  if (outcome.state !== 'valid') {
    throw new Error(`Session invalid (${outcome.reason})`);
  }
}
