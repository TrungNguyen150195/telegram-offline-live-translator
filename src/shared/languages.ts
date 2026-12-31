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
 * MT pass path for a pair. Direct pairs are one pass; de<->vi (neither side
 * English) pivots through English inside the same runtime, transparent to the
 * user (AC-7).
 *
 * Pairs involving English itself are always DIRECT ([from, to]): the
 * bergamot-en-x / bergamot-x-en models exist and are exactly the pivot legs.
 * Blindly inserting the English pivot for them produced the degenerate
 * ['en', 'en', 'vi'] path (nonexistent en->en model) when a pivot-aware
 * engine was nested per-hop — the de<->vi / vi->de crash regression.
 */
export function pivotPath(from: Lang, to: Lang): Lang[] {
  if (from === to) return [from];
  if (from === 'en' || to === 'en' || DIRECT_PAIRS.has(`${from}->${to}` as LangPair)) {
    return [from, to];
  }
  return [from, 'en', to];
}

export function isDirectPair(pair: LangPair): boolean {
  return DIRECT_PAIRS.has(pair);
}
