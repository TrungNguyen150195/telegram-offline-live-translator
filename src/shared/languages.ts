import type { Lang, LangPair } from './types';

export const SUPPORTED_PAIRS: readonly LangPair[] = ['de->en', 'en->de', 'de->vi', 'vi->de'];

/**
 * Pairs with a direct WASM-ready MT model (Bergamot/Firefox Translations).
 * de<->vi has no direct WASM-ready model (BA Resolved Decision 6) and pivots via English.
 */
const DIRECT_PAIRS: ReadonlySet<LangPair> = new Set(['de->en', 'en->de']);

export function parsePair(pair: LangPair): { from: Lang; to: Lang } {
  const [from, to] = pair.split('->');
  return { from: from as Lang, to: to as Lang };
}

/**
 * MT pass path for a pair. Direct pairs are one pass; de<->vi pivots via
 * English (two passes) inside the same runtime — transparent to the user (AC-7).
 */
export function pivotPath(from: Lang, to: Lang): Lang[] {
  if (from === to) return [from];
  if (DIRECT_PAIRS.has(`${from}->${to}` as LangPair)) return [from, to];
  return [from, 'en', to];
}

export function isDirectPair(pair: LangPair): boolean {
  return DIRECT_PAIRS.has(pair);
}
