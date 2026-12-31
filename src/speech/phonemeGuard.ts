/**
 * Phoneme-id guard (issue #16): piper-tts-web feeds RAW espeak phoneme ids
 * into the ONNX input tensor without validating them against the voice's
 * `phoneme_id_map`. A voice trained against different espeak data (e.g.
 * vi_VN-25hours-single-low receiving newer tone/stress codes) then crashes
 * the encoder embedding Gather (indices out of bounds) and kills the whole
 * synthesis.
 *
 * Guard policy (issue #16, AC-2/AC-3):
 *  - ids the map does not know are DROPPED (speech keeps working; the
 *    dropped codes are prosody/stress hints, not content);
 *  - REJECT only when the filtered sequence is degenerate (empty, or more
 *    than MAX_DROP_FRACTION of the ids dropped) — that means the model and
 *    the shipped espeak data are fundamentally incompatible, and the caller
 *    should surface a clear error instead of garbage audio.
 *
 * Pure functions, no DOM/worker/network — headless-testable; the worker
 * (neural.worker.ts) wires them around its phonemize runtime.
 */

/** The voice config's phoneme_id_map: symbol -> array of token ids. */
export type PhonemeIdMap = Record<string, readonly number[]>;

/** Build the set of ids the map actually knows (valid token space). */
export function validPhonemeIds(map: PhonemeIdMap): Set<number> {
  const valid = new Set<number>();
  for (const ids of Object.values(map)) {
    for (const id of ids) valid.add(id);
  }
  return valid;
}

export interface GuardedPhonemes {
  /** Filtered ids (in-map only, original order preserved). */
  ids: number[];
  /** How many ids were dropped as out-of-map. */
  dropped: number;
  /**
   * True when the filtered sequence is unusable (empty, or the drop fraction
   * exceeded MAX_DROP_FRACTION) — the caller must reject, not synthesize.
   */
  degenerate: boolean;
}

/** Drop fraction above which the sequence is treated as incompatible. */
export const MAX_DROP_FRACTION = 0.2;

/**
 * Filter out-of-map ids from a phoneme sequence (issue #16, AC-2): ids the
 * voice config's map does not know are removed; everything else (including
 * BOS/EOS/padding, which are part of the map) is kept in order.
 */
export function guardPhonemeIds(ids: readonly number[], validIds: ReadonlySet<number>): GuardedPhonemes {
  const kept: number[] = [];
  let dropped = 0;
  for (const id of ids) {
    if (validIds.has(id)) {
      kept.push(id);
    } else {
      dropped += 1;
    }
  }
  const degenerate = ids.length > 0 ? kept.length === 0 || dropped / ids.length > MAX_DROP_FRACTION : false;
  return { ids: kept, dropped, degenerate };
}
