/**
 * User-adjustable speech rate (issue #18): persisted under the dedicated
 * `speech-rate.v1` key — same dedicated-namespace pattern as `speech.v1`
 * (speech toggle) and `diarization.v1` (diarization toggle); never inside
 * the transcripts / model-cache namespaces.
 *
 * Semantics (BA decisions):
 *  - Range 1.0x..2.0x, step 0.05, DEFAULT 1.15 (the pre-#18 feel — at the
 *    default the behavior is byte-identical to before this feature).
 *  - Stored as a plain decimal string; a garbled/non-numeric stored value
 *    falls back to the default, an out-of-range numeric value is clamped
 *    into [1.0, 2.0] — storage problems never crash (try/catch +
 *    session-only fallback, mirroring read/writeDiarizationEnabled).
 *  - The value is the user's BASE rate R: Speaker 1 = exactly R
 *    (Web Speech `utterance.rate = R`, neural `length_scale = 1/R`); the
 *    bounded per-speaker pitch/length-scale factors (#11) stay RELATIVE
 *    multipliers of R (issue #18, AC-5 — migration of the #11 AC-14 fixed
 *    "1.15" baseline).
 */
import { SPEAK_RATE } from './tts';

/** Slider range (issue #18, AC-1). Floor 1.0 per the confirmed direction. */
export const MIN_SPEAK_RATE = 1.0;
export const MAX_SPEAK_RATE = 2.0;
export const SPEAK_RATE_STEP = 0.05;
/** The pre-#18 fixed feel; `SPEAK_RATE` survives as this default value. */
export const DEFAULT_SPEAK_RATE = SPEAK_RATE;

export const SPEAK_RATE_STORAGE_KEY = 'speech-rate.v1';

/** Minimal storage surface (localStorage or a test fake). */
export interface SpeechRateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Clamp a numeric rate into the slider range [1.0, 2.0]. */
export function clampSpeechRate(value: number): number {
  return Math.min(MAX_SPEAK_RATE, Math.max(MIN_SPEAK_RATE, value));
}

/**
 * Read the persisted base rate; garbage/non-numeric -> default, out-of-range
 * -> clamped, storage unavailable -> default (never throws).
 */
export function readSpeechRate(storage?: SpeechRateStorage | null): number {
  try {
    const raw = storage?.getItem(SPEAK_RATE_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === '') return DEFAULT_SPEAK_RATE;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_SPEAK_RATE;
    return clampSpeechRate(parsed);
  } catch {
    return DEFAULT_SPEAK_RATE;
  }
}

/** Persist the base rate (clamped); storage failures degrade to session-only. */
export function writeSpeechRate(rate: number, storage?: SpeechRateStorage | null): void {
  try {
    storage?.setItem(SPEAK_RATE_STORAGE_KEY, String(clampSpeechRate(rate)));
  } catch {
    /* persistence unavailable: keep session state */
  }
}

/** Slider value label, e.g. "1.15x", "1.3x", "2x". */
export function formatSpeechRate(rate: number): string {
  return `${parseFloat(rate.toFixed(2))}x`;
}
