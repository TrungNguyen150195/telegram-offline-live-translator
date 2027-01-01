/**
 * Issue #53 (AC-FRAG-1) — the fragment-segment detection predicate.
 *
 * PURE logic, no pipeline imports: a finalized segment is a FRAGMENT iff it
 * has at most FRAGMENT_MAX_WORDS words AND its spoken duration is unknown or
 * under FRAGMENT_MAX_DURATION_MS. Threshold derivation (issue #49 device
 * evidence): "Und." (1 word), "Mut weiner" (2), "Noch ein paar." (3),
 * "Und da hatte ich." (4) are all captured; the 6-word mid-thought fragment
 * ("Eine bestimmte Erfahrung, wo ein.") is OUT of scope (documented residual
 * class in the #53 BA spec). The duration gate keeps genuinely long-but-short-
 * worded utterances (e.g. a slow 3-word question) out of the buffer when the
 * engine reports word timestamps; when duration is UNKNOWN the word gate
 * alone decides (hybrid-safe default — a mis-timestamped long utterance must
 * never be buffered forever).
 */
import { toSentenceLine } from '../mt/context';

export const FRAGMENT_MAX_WORDS = 4;
export const FRAGMENT_MAX_DURATION_MS = 2000;

/** Buffer bounds (AC-FRAG-2): exceeding either flushes the chain best-effort. */
export const FRAGMENT_BUFFER_MAX_COUNT = 3;
export const FRAGMENT_BUFFER_MAX_CHARS = 120;

/**
 * Silence-flush bound (AC-FRAG-5): the worst-case added latency for an
 * unmerged fragment (single reset-on-event timer, OQ-2 confirmed default).
 */
export const FRAGMENT_FLUSH_SILENCE_MS = 10_000;

/** Whitespace word count of the single-line form (empty text -> 0). */
export function fragmentWordCount(text: string): number {
  const line = toSentenceLine(text);
  if (!line) return 0;
  return line.split(' ').filter(Boolean).length;
}

/**
 * Segment duration from the tinyasr word timestamps — defined ONLY when BOTH
 * bounds are present and ordered (real.ts forwards startMs/endMs as reported;
 * the endMs ?? now() fallback mixes clocks and must NOT be used, per the BA
 * grounding).
 */
export function segmentDurationMs(
  startMs: number | null | undefined,
  endMs: number | null | undefined,
): number | undefined {
  if (startMs == null || endMs == null || endMs < startMs) return undefined;
  return endMs - startMs;
}

/** AC-FRAG-1: fragment iff words <= 4 AND (duration unknown OR < 2000 ms). */
export function isFragmentSegment(text: string, durationMs?: number): boolean {
  if (fragmentWordCount(text) > FRAGMENT_MAX_WORDS) return false;
  return durationMs === undefined || durationMs < FRAGMENT_MAX_DURATION_MS;
}
