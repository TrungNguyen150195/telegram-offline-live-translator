/**
 * Pack-id derivation — the SINGLE source of truth (AC-14).
 *
 * Ids must be derivable offline (no manifest fetch) so the cache can be
 * checked before any network access, and they must match the ids published in
 * public/models/manifest.json exactly:
 *
 *   ASR:  tinyasr-<from>            (source-language pack)
 *   MT:   bergamot-<from>-<to>      (directional — de->en needs bergamot-de-en)
 *   Pivot (de<->vi): two directional MT packs via English, e.g.
 *         de->vi needs bergamot-de-en + bergamot-en-vi.
 *
 * Note: manifest sha256 checksums remain 000…0 placeholders until the real
 * GitHub Release artifacts ship (declared v1 boundary); the ids, however, are
 * final and follow this convention.
 */
import type { LangPair } from '../shared/types';
import { isDirectPair, parsePair } from '../shared/languages';

export function requiredPackIds(pair: LangPair): string[] {
  const { from, to } = parsePair(pair);
  const ids = [`tinyasr-${from}`];
  if (isDirectPair(pair)) {
    ids.push(`bergamot-${from}-${to}`);
  } else {
    ids.push(`bergamot-${from}-en`, `bergamot-en-${to}`);
  }
  return ids;
}
