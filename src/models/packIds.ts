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
 *   LLM (#44): one instruct GGUF serving BOTH directions of a de<->vi pair
 *         in a single direct pass (no English pivot), served by the WebGPU +
 *         Wllama-CPU runtimes and the #49 native llama.cpp chain:
 *         - llm-qwen3-1.7b-q4 (#49 rework: upgraded from llm-qwen3-0.6b-q4 —
 *           0.6B scored 2/10 vs 1.7B 10/10 on the same battery) — the
 *           low-RAM default (< 6 GB physical RAM, AC-57-3c);
 *         - llm-qwen3-4b-q4 (#57: Qwen3-4B-Q4_K_M, official Qwen HF build —
 *           measured de->vi ~9/10 vs 1.7B ~6/10) — the >= 6 GB default,
 *           GATED on the device-QA round (AC-57-3e/AC-57-5f). The 0.6B entry
 *           stays in the manifest so existing installs keep history.
 *
 * Note: manifest sha256 checksums remain 000…0 placeholders until the real
 * GitHub Release artifacts ship (declared v1 boundary); the ids, however, are
 * final and follow this convention.
 */
import type { Lang, LangPair } from '../shared/types';
import { isDirectPair, parsePair } from '../shared/languages';
import { getDeviceMemoryGb } from './deviceMemory';

/** The 4B pack id (#57, AC-57-1a) — the >= 6 GB default (post device-QA gate). */
export const LLM_MT_PACK_ID_4B = 'llm-qwen3-4b-q4';

/** The 1.7B pack id (#49) — the low-RAM default (< 6 GB) and the pre-gate default. */
export const LLM_MT_PACK_ID_1_7B = 'llm-qwen3-1.7b-q4';

/**
 * Issue #57 (AC-57-2a): the TARGET default on-device LLM translator pack —
 * Qwen3-4B Q4_K_M GGUF (~2.33 GB, official Qwen/Qwen3-4B-GGUF Hugging Face
 * build; measured de->vi ~9/10 vs 1.7B ~6/10, vi->de ~7/10 vs ~3/10 on the
 * #49 battery). One GGUF serves BOTH de->vi and vi->de.
 *
 * ROLLOUT GATE (AC-57-3e): this constant names the post-gate default for
 * >= 6 GB devices. The RUNTIME default is resolved per device through
 * resolveLlmMtPackId() — until the device-QA round (AC-57-5) PASSes,
 * LLM_4B_DEVICE_QA_GATE_PASSED keeps every device on the 1.7B default.
 */
export const LLM_MT_PACK_ID = LLM_MT_PACK_ID_4B;

/**
 * OQ-1 DECISION (AC-57-3b/3c): the physical-RAM threshold for the 4B default.
 * >= 6 GB -> 4B; < 6 GB -> 1.7B (this IS the low-RAM fallback rule).
 */
export const LLM_4B_MIN_DEVICE_MEMORY_GB = 6;

/**
 * AC-57-3e rollout gate: the 4B default is shipped ONLY after the device-QA
 * round (AC-57-5) verdict is PASS. While false, resolveLlmMtPackId() returns
 * the 1.7B default on EVERY device (the 4B pack stays in the manifest and is
 * reachable only through an explicit override — opt-in, AC-57-5f). Flip this
 * single constant to ship the flip after a PASS verdict.
 */
export const LLM_4B_DEVICE_QA_GATE_PASSED = false;

/**
 * User-facing model override (AC-57-3d): when set, it WINS over the
 * RAM-threshold default and over the rollout gate (existing selection
 * semantics preserved — an explicit user choice is never second-guessed).
 * Injectable per session (tests / the device-QA opt-in path); null = no
 * override, the RAM rule applies.
 */
let llmMtPackOverride: string | null = null;

export function setLlmMtPackOverride(packId: string | null): void {
  llmMtPackOverride = packId;
}

export function getLlmMtPackOverride(): string | null {
  return llmMtPackOverride;
}

export interface LlmPackSelectionOptions {
  /** Physical RAM in GiB (defaults to the deviceMemory seam query). */
  deviceMemoryGb?: number | null;
  /** Explicit model override — wins over the default (AC-57-3d). */
  overridePackId?: string | null;
  /** Rollout-gate override (tests); defaults to LLM_4B_DEVICE_QA_GATE_PASSED. */
  deviceQaGatePassed?: boolean;
}

/**
 * AC-57-3 (OQ-1): resolve the ACTIVE default LLM MT pack id.
 *
 * Precedence:
 *   1. explicit override (AC-57-3d — the override wins over the default);
 *   2. rollout gate not passed -> 1.7B on EVERY device (AC-57-3e);
 *   3. >= 6 GB physical RAM -> 4B, < 6 GB -> 1.7B (AC-57-3b/3c);
 *   4. unknown RAM -> conservative 1.7B (never OOM a small device).
 */
export function resolveLlmMtPackId(opts: LlmPackSelectionOptions = {}): string {
  const override = opts.overridePackId !== undefined ? opts.overridePackId : llmMtPackOverride;
  if (override) return override;
  const gatePassed = opts.deviceQaGatePassed ?? LLM_4B_DEVICE_QA_GATE_PASSED;
  if (!gatePassed) return LLM_MT_PACK_ID_1_7B;
  const gb = opts.deviceMemoryGb !== undefined ? opts.deviceMemoryGb : getDeviceMemoryGb();
  if (gb === null || !Number.isFinite(gb) || gb <= 0) return LLM_MT_PACK_ID_1_7B;
  return gb >= LLM_4B_MIN_DEVICE_MEMORY_GB ? LLM_MT_PACK_ID_4B : LLM_MT_PACK_ID_1_7B;
}

/** The ACTIVE LLM pack id for this session (resolved default or override). */
export function requiredLlmMtPackId(): string {
  return resolveLlmMtPackId();
}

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
 *
 * Issue #57 (AC-57-3): the LLM pack is the RESOLVED default (RAM threshold
 * via the deviceMemory seam, rollout gate, override) — exactly one LLM pack
 * either way. Callers that need to pin the selection pass opts through.
 */
export function requiredPackIdsForLlm(pair: LangPair, opts: LlmPackSelectionOptions = {}): string[] {
  const { from } = parsePair(pair);
  return [`tinyasr-${from}`, resolveLlmMtPackId(opts)];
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
