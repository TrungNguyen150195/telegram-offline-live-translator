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
  /**
   * On-device diarized speaker identity (issue #11, AC-1): 1-based label
   * rendered as "Speaker N". null/absent when diarization is disabled
   * (AC-4: behavior identical to pre-#11) or no speaker could be assigned.
   * A segment always carries exactly ONE (dominant) label — diarization
   * never splits a segment (issue #11 edge cases).
   */
  speakerId?: number | null;
  /** The language pair this caption was produced under; used to reject stale content. */
  pair: LangPair;
  /** Session state generation at creation time (language switches bump it, AC-8). */
  generation: number;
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
  /** Stable id, e.g. "tinyasr-de", "bergamot-en-de" or "tts-vi" (neural voice, issue #9). */
  id: string;
  kind: 'asr' | 'mt' | 'tts';
  /** Languages the pack serves (ASR: source lang; MT: both directions). */
  langs: Lang[];
  /** Absolute download URL (GitHub Releases asset). */
  url: string;
  /** SHA-256 of the complete file (hex). */
  sha256: string;
  /** Total size in bytes (from the release manifest, for progress + storage math). */
  bytes: number;
  /**
   * Per-pack speaker pin (issue #22, AC-22.7.3, optional): for multi-speaker
   * voice packs (one VITS model, several audible voices) — the speaker index
   * of the model's speaker_id_map this pack is pinned to. The pack container
   * header carries the same pin; this manifest field documents it.
   */
  speakerId?: number;
}

/** Metadata persisted next to an installed pack. */
export interface PackMeta {
  id: string;
  sha256: string;
  bytes: number;
  installedAt: number;
}
