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
import type { Lang, LangPair } from '../shared/types';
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

/**
 * Neural TTS voice pack id (issue #9): `tts-<lang>` (tts-vi / tts-de / tts-en).
 *
 * DELIBERATELY NOT part of requiredPackIds (AC-NTTS-5): session-start gating
 * (AC-14 cache-first semantics) must never require TTS packs — speech works
 * without them via the Web Speech API fallback. TTS packs are downloaded
 * on-demand from the same manifest/ModelStore pipeline when the user opts in.
 */
export function neuralTtsPackId(lang: Lang, variant = 0): string {
  // Variant 0 = the base voice; n > 0 = additional voice models for the same
  // language (issue #11, AC-8): distinct per-speaker neural voices. Extra
  // variants are optional manifest entries — session start never needs them.
  return variant <= 0 ? `tts-${lang}` : `tts-${lang}-${variant + 1}`;
}
