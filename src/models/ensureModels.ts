/**
 * Cache-first model readiness (AC-14/AC-15, issue #2).
 *
 * The Cache API is consulted BEFORE any network access: a fully cached pair
 * starts with zero network calls, and only genuinely missing packs go to the
 * manifest/download path. Network failures degrade to the dismissible
 * offline banner instead of blocking session start (AC-14/AC-15).
 */
import { AppError, ErrorCode } from '../shared/errors';
import type { LangPair } from '../shared/types';
import type { ModelStore } from './store';

/** Pack ids required for a language pair (naming: tinyasr-<src>, bergamot-<a>-<b>). */
export function requiredPackIds(pair: LangPair): string[] {
  const [from, to] = pair.split('->') as ['de' | 'en' | 'vi', 'de' | 'en' | 'vi'];
  return [`tinyasr-${from}`, `bergamot-${from}-${to}`];
}

/**
 * AC-14 gate: cache-first readiness check. Verifies required packs from the
 * Cache API before any network access and reports what is missing so the
 * caller can download just the gap (progress per pack, AC-9) or show the
 * non-blocking offline banner (AC-14) with retryable errors (AC-15).
 */
export async function packsReadyOrOffline(
  store: ModelStore,
  pair: LangPair,
): Promise<{ ready: boolean; missing: string[] }> {
  const installed = await store.listInstalled();
  const have = new Set(installed.map((m) => m.id));
  const missing = requiredPackIds(pair).filter((id) => !have.has(id));
  return { ready: missing.length === 0, missing };
}

export { AppError, ErrorCode };
