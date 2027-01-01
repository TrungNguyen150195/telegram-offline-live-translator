/** Pack-id derivation — the SINGLE source of truth (AC-14).
 *
 * Ids must be derivable offline (no manifest fetch) so the cache can be
 * checked before any network access, and they must match the ids published in
 * public/models/manifest.json exactly:
 *
 *   ASR:  tinyasr-<from>            (source-language pack)
 *   MT:   bergamot-<from>-<to>      (directional — de->en needs bergamot-de-en)
 *   Pivot (de<->vi): two directional MT packs via English, e.g.
 *         de->vi needs bergamot-de-en + bergamot-en-vi.
 *   LLM (#44): llm-qwen3-1.7b-q4 — one instruct GGUF serving BOTH directions
 *         of a de<->vi pair in a single direct pass (no English pivot).
 *         (#49 rework: upgraded from llm-qwen3-0.6b-q4 — 0.6B scored 2/10 vs
 *         1.7B 10/10 on the same 10-sentence translation battery; the old
 *         entry stays in the manifest so existing installs keep history.)
 *
 * Note: manifest sha256 checksums remain 000…0 placeholders until the real
 * GitHub Release artifacts ship (declared v1 boundary); the ids, however, are
 * final and follow this convention.
 */
import type { Lang, LangPair } from '../shared/types';
import { isDirectPair, parsePair } from '../shared/languages';

/**
 * Issue #44: the on-device LLM translator pack (Qwen3-1.7B Q4_K_M GGUF,
 * ~1.3 GB, official lmstudio-community Hugging Face build; #49 rework round 3
 * switched from Qwen3-0.6B — measured translation quality 10/10 vs 2/10 on
 * the same battery). One GGUF serves BOTH de->vi and vi->de (and the
 * WebGPU + Wllama-CPU runtimes), so a de<->vi session needs only the
 * source-language ASR pack + this pack.
 */
export const LLM_MT_PACK_ID = 'llm-qwen3-1.7b-q4';

/**
 * True when the pair is German <-> Vietnamese — the LLM engine's direct
 * single-pass path (#44). en pairs stay on Bergamot.
 */
export function isLlmPair(pair: LangPair): boolean {
  const { from, to } = parsePair(pair);
  return (from === 'de' && to === 'vi') || (from === 'vi' && to === 'de');
}

/**
 * Required pack ids when the LLM MT path is selected for the pair (#44,
 * AC-LLM-6): the source ASR pack + the ONE LLM pack — the two Bergamot pivot
 * legs are NOT required (and the Bergamot engine is not booted).
 */
export function requiredPackIdsForLlm(pair: LangPair): string[] {
  const { from } = parsePair(pair);
  return [`tinyasr-${from}`, LLM_MT_PACK_ID];
}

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
 * Issue #30: exactly ONE voice pack per language — no variant suffix.
 *
 * DELIBERATELY NOT part of requiredPackIds (AC-NTTS-5): session-start gating
 * (AC-14 cache-first semantics) must never require TTS packs — speech works
 * without them via the Web Speech API fallback. TTS packs are downloaded
 * on-demand from the same manifest/ModelStore pipeline when the user opts in.
 */
export function neuralTtsPackId(lang: Lang): string {
  return `tts-${lang}`;
}
