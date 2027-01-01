/** Supported languages in v1. */
export type Lang = 'de' | 'en' | 'vi';

/** The four v1 language pairs (AC-8). */
export type LangPair = 'de->en' | 'en->de' | 'de->vi' | 'vi->de';

/** One caption line in the live captions view (AC-5 / AC-6). */
export interface Caption {
  /** ASR segment id, stable across partial -> final updates. */
  id: string;
  sourceText: string;
  /** null until the MT pass for the finalized segment completes (AC-6). */
  translatedText: string | null;
  /**
   * Throttled streaming translation of the still-partial text (issue #8).
   * Rendered dimmed/italic and replaced in place by `translatedText` when
   * the final translation lands; absent on finals.
   */
  provisionalTranslation?: string | null;
  /** Partial hypotheses are rendered dimmed/italic (AC-5). */
  isPartial: boolean;
  /** The language pair this caption was produced under; used to reject stale content. */
  pair: LangPair;
  /** Session state generation at creation time (language switches bump it, AC-8). */
  generation: number;
  /**
   * Issue #71 (AC-CM, RENDER-STATE-ONLY): this caption is a NON-ANCHOR
   * member of a resolved fragment chain whose ONE joined row renders at the
   * anchor caption with this id. The view hides the row while its anchor is
   * still in the render window (standalone fallback when the anchor is
   * gone). NEVER persisted — `StoredTranscript` is untouched, and captions
   * restored from storage carry no marker.
   */
  mergedInto?: string;
  /**
   * Issue #71 (AC-CM, RENDER-STATE-ONLY): on the ANCHOR row of a resolved
   * fragment chain — the JOINED source text (the exact merged unit that was
   * translated). Carried by the anchor itself so the joined row does not
   * depend on member rows still being present. Never persisted.
   */
  mergedSource?: string;
}

export type SessionPhase =
  | 'idle'
  | 'recording'
  | 'paused'
  | 'stopped'
  | 'mic-error'
  | 'unsupported';

/** A downloadable model pack advertised by a GitHub Releases manifest. */
export interface ModelPackDescriptor {
  /**
   * Stable id, e.g. "tinyasr-de", "bergamot-en-de" or "tts-vi" (neural voice, issue #9).
   * #44/#49/#57: "llm-qwen3-4b-q4" (the >= 6 GB default, AC-57-2a) and
   * "llm-qwen3-1.7b-q4" (the low-RAM default + pre-gate default, AC-57-3c/3e)
   * are the on-device LLM translator entries (kind "llm"); the retired
   * "llm-qwen3-0.6b-q4" entry remains in the manifest for history.
   */
  id: string;
  kind: 'asr' | 'mt' | 'tts' | 'llm';
  /** Languages the pack serves (ASR: source lang; MT: both directions). */
  langs: Lang[];
  /** Absolute download URL (GitHub Releases asset). */
  url: string;
  /** SHA-256 of the complete file (hex). */
  sha256: string;
  /** Total size in bytes (from the release manifest, for progress + storage math). */
  bytes: number;
}

/** Metadata persisted next to an installed pack. */
export interface PackMeta {
  id: string;
  sha256: string;
  bytes: number;
  installedAt: number;
}
