/**
 * Speaker service (issue #7): speaks FINALIZED TRANSLATED captions aloud via
 * the browser Web Speech API (speechSynthesis) — no cloud TTS anywhere
 * (AC-TTS-5, product invariant: speech works fully offline once OS voices
 * are installed).
 *
 * - speakFinalized(): deduped by segment id — each finalized segment is
 *   spoken at most once (AC-TTS-2); partials never reach this module (the
 *   pipeline only reports finalized+translated segments).
 * - Utterance language is the pair's TARGET locale (de->de-DE, en->en-US,
 *   vi->vi-VN) with a best-match voice (exact locale, then language-prefix
 *   match). No matching voice -> default voice fallback + a ONE-TIME hint
 *   (AC-TTS-6); speech never crashes or blocks on missing voices.
 * - Async voice loading (Chrome populates getVoices() asynchronously):
 *   the voice is RE-PICKED on every speak, so a fallback decision made while
 *   the voice list is empty is never latched — once voiceschanged fires (or
 *   the list populates), subsequent speaks automatically use the matching
 *   voice. The no-voice hint is deferred until the list has had a chance to
 *   load (voiceschanged fired, list non-empty, or a grace period elapsed) so
 *   it never fires spuriously.
 * - LOCAL-VOICE PREFERENCE (zero-cloud, AC-TTS-5): Chrome also lists
 *   server-backed "Google" network voices (localService === false). Those
 *   are NEVER used — a network-only match for the target language is treated
 *   as no match (fallback voice + hint) so speech stays fully offline. Among
 *   eligible voices, localService === true is preferred.
 * - cancel() stops in-flight speech (stop/pause/switch/backgrounding).
 * - Toggle state persists under the dedicated 'speech.v1' localStorage key —
 *   a separate namespace from transcripts and model-cache keys (AC-TTS-1).
 *
 * The speechSynthesis surface is injectable so tests run headless with a
 * fake (same pattern as the other browser-API seams in this codebase).
 */
import type { Lang } from '../shared/types';

export interface SpeechVoiceLike {
  lang: string;
  name?: string;
  default?: boolean;
  /**
   * Chrome reports false for network (server-backed Google) voices and true
   * for installed system voices. Network voices are excluded entirely — the
   * product promise is zero-cloud speech (AC-TTS-5). Voices that do not
   * report the flag (older engines/tests) are treated as local.
   */
  localService?: boolean;
}

export interface SpeechUtteranceLike {
  text: string;
  lang: string;
  voice: SpeechVoiceLike | null;
  rate: number;
  /**
   * Web Speech pitch (0..2, default 1). Set only for per-speaker distinctness
   * when no second voice is available (issue #11, AC-9); Speaker 1 always
   * stays at the default (baseline, AC-14).
   */
  pitch?: number;
  onstart?: () => void;
  onend?: () => void;
  onerror?: () => void;
}

export interface SpeechSynthesisLike {
  getVoices(): SpeechVoiceLike[];
  speak(utterance: SpeechUtteranceLike): void;
  cancel(): void;
  /**
   * Chrome-style async voice loading: getVoices() may return [] until the
   * voiceschanged event fires. Optional so fakes can omit it.
   */
  addEventListener?(type: 'voiceschanged', listener: () => void): void;
  removeEventListener?(type: 'voiceschanged', listener: () => void): void;
}

export interface SpeakerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const SPEECH_STORAGE_KEY = 'speech.v1';

/** Target locales per source language (best-match by prefix, e.g. vi-VN). */
export const TARGET_LOCALES: Record<Lang, string> = {
  de: 'de-DE',
  en: 'en-US',
  vi: 'vi-VN',
};

/**
 * Playback rate for spoken translations (issue #8, AC-PT-6): faster than the
 * default 1.0 for a snappier feel; local-voice preference and all other
 * semantics unchanged.
 */
export const SPEAK_RATE = 1.15;

/**
 * Bounded per-speaker pitch offsets (issue #11, AC-9): used only when fewer
 * than 2 eligible voices exist for the locale (or when more speakers than
 * voices wrap around). Speaker 1 stays at 1.0 = baseline (AC-14); the range
 * 0.85..1.4 keeps every voice clearly intelligible inside Web Speech's 0..2.
 */
export const PER_SPEAKER_PITCH = [1.0, 1.25, 0.85, 1.4];

/** Deterministic pitch factor for a 1-based speaker label (bounded, AC-9). */
export function speakerPitchFactor(speakerId: number): number {
  return PER_SPEAKER_PITCH[(Math.max(1, Math.round(speakerId)) - 1) % PER_SPEAKER_PITCH.length];
}

export interface SpeakerOptions {
  /** Injectable speechSynthesis; null/undefined -> speech unsupported. */
  synth?: SpeechSynthesisLike | null;
  /** Injectable persistence (defaults to localStorage). */
  storage?: SpeakerStorage;
  /** Called ONCE when no voice matches the target language (AC-TTS-6 hint). */
  onHint?: (message: string) => void;
  /** Injectable clock-free factory for utterances (tests capture these). */
  createUtterance?: (text: string, lang: string) => SpeechUtteranceLike;
  /**
   * How long to wait (ms) for the async voice list before treating an EMPTY
   * list as "no voice installed" for hint purposes. Default 2000 ms — long
   * past Chrome's voiceschanged in practice, short enough to stay useful.
   */
  graceMs?: number;
  /** Injectable clock for the grace period (tests). */
  now?: () => number;
  /**
   * Live base rate R for spoken translations (issue #18): consulted on EVERY
   * speak, so the next utterance after a slider change uses the new value
   * with no cancel/restart — utterances already handed to the synthesizer
   * keep their rate (next-speak-only policy, AC-3/AC-6). Absent = the fixed
   * pre-#18 default (SPEAK_RATE = 1.15). Speaker 1 / no speaker label is
   * spoken at exactly R (AC-5); per-speaker PITCH offsets stay independent
   * of the rate.
   */
  getRate?: () => number;
}

export interface Speaker {
  /** Persisted toggle state (AC-TTS-1). */
  readonly enabled: boolean;
  setEnabled(on: boolean): void;
  /**
   * Speak one finalized translated segment; deduped by segment id.
   * `speakerId` (issue #11): optional 1-based diarized speaker label —
   * per-speaker voice/pitch assignment; undefined = the pre-#11 single-voice
   * behavior (diarization OFF / unassigned, AC-4). Speaker 1 always gets the
   * baseline voice at the baseline rate (AC-14). The mapping is a pure
   * function of (speakerId, currently-installed local voices) evaluated on
   * EVERY speak — stable for repeated speaks in a session (AC-10), never
   * latched from a stale/empty voice list, and it resets naturally on a pair
   * switch because the target locale (and its voices) change (AC-13/AC-16).
   */
  speakFinalized(segmentId: string, text: string, targetLang: Lang, speakerId?: number): void;
  /** Stop in-flight speech immediately (AC-TTS-4). */
  cancel(): void;
  /** True when a voice matching the target language is installed. */
  hasVoiceFor(lang: Lang): boolean;
  /**
   * Drop the spoken-segment dedupe state (fresh session, AC-8).
   * Issue #26 (AC-2): `keepLang` marks a PAIR SWITCH — the neural backend
   * then keeps only the new target language's workers warm ("target-language-
   * only residency") and evicts (terminates) the rest; undefined = the
   * pre-#26 full teardown. The Web Speech backend has no worker cache and
   * ignores it.
   */
  reset(keepLang?: Lang): void;
}

const FALLBACK_HINT = (locale: string) =>
  `No ${locale} speech voice is installed on this device — speech uses the default voice. Install a ${locale} system voice for correct pronunciation: macOS: System Settings > Accessibility > Spoken Content > System voice > Manage Voices; Windows: Settings > Time & Language > Speech; Linux: your speech-dispatcher/TTS settings.`;

/** Grace period before an EMPTY voice list counts as "no voice installed". */
const DEFAULT_GRACE_MS = 2000;

export function createSpeaker(options: SpeakerOptions = {}): Speaker {
  const synth = options.synth ?? (typeof globalThis !== 'undefined' ? getGlobalSynth() : null);
  const storage = options.storage ?? defaultStorage();
  const createUtterance =
    options.createUtterance ?? ((text: string, lang: string) => defaultUtterance(text, lang));
  const now = options.now ?? Date.now;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;

  // Async voice loading: Chrome's getVoices() is empty until voiceschanged
  // fires. Track load state so the no-voice hint never fires on an empty
  // list that is merely still loading.
  let voicesLoaded = false;
  const onVoicesChanged = () => {
    voicesLoaded = true;
  };
  synth?.addEventListener?.('voiceschanged', onVoicesChanged);
  const createdAt = now();

  // Persisted toggle (AC-TTS-1); default OFF (speech is opt-in).
  let enabled = false;
  try {
    enabled = storage.getItem(SPEECH_STORAGE_KEY) === 'on';
  } catch {
    /* storage unavailable: session-only default */
  }

  const spoken = new Set<string>();
  const hinted = new Set<string>();

  const isLocal = (v: SpeechVoiceLike) => v.localService === true;
  // macOS lists enhanced/premium-quality voices (e.g. "Linh (Enhanced)") as
  // separate entries next to the basic one; prefer them for better
  // pronunciation (issue #7/#8 voice quality feedback). Matching is
  // case-insensitive and also covers "Premium"/"Elite" style markers.
  const isEnhanced = (v: SpeechVoiceLike) => /enhanced|premium|elite/i.test(v.name ?? '');
  const qualityScore = (v: SpeechVoiceLike): number =>
    isLocal(v) && isEnhanced(v) ? 3 : isEnhanced(v) ? 2 : isLocal(v) ? 1 : 0;

  /**
   * ALL eligible (zero-cloud, AC-TTS-5: localService !== false only) voices
   * matching the target locale, best first (exact locale before prefix
 * match, enhanced/local preferred within a group). The head of this list is
   * the pre-#11 pickVoice() result; per-speaker voices (issue #11) walk
   * further down the ranking. Evaluated fresh on every speak.
   */
  function rankEligibleVoices(lang: Lang): SpeechVoiceLike[] {
    if (!synth) return [];
    const locale = TARGET_LOCALES[lang].toLowerCase();
    const base = lang.toLowerCase();
    const voices = synth.getVoices() ?? [];
    if (voices.length > 0) voicesLoaded = true;
    // Zero-cloud (AC-TTS-5 / AC-11): never use network voices
    // (localService === false, e.g. Chrome's server-backed "Google" voices).
    const eligible = voices.filter((v) => v.lang && v.localService !== false);
    const byQuality = (a: SpeechVoiceLike, b: SpeechVoiceLike) => qualityScore(b) - qualityScore(a);
    const exact = eligible.filter((v) => v.lang!.toLowerCase() === locale).sort(byQuality);
    const prefix = eligible
      .filter((v) => v.lang!.toLowerCase().startsWith(base) && v.lang!.toLowerCase() !== locale)
      .sort(byQuality);
    return [...exact, ...prefix];
  }

  function pickVoice(lang: Lang): SpeechVoiceLike | null {
    return rankEligibleVoices(lang)[0] ?? null;
  }

  /**
   * Whether the "no voice" hint is justified for this language: only when
   * the voice list has actually had a chance to load (non-empty, or
   * voiceschanged fired, or the grace period elapsed) — never on a list
   * that is merely still loading (would fire spuriously in Chrome).
   */
  function shouldHint(): boolean {
    if (!synth) return true; // API unsupported: hint immediately.
    const voices = synth.getVoices() ?? [];
    if (voices.length > 0) return true; // populated list, genuinely no eligible match
    return voicesLoaded || now() - createdAt >= graceMs;
  }

  function hintOnce(lang: Lang): void {
    if (hinted.has(lang)) return;
    hinted.add(lang);
    options.onHint?.(FALLBACK_HINT(TARGET_LOCALES[lang]));
  }

  return {
    get enabled() {
      return enabled;
    },

    setEnabled(on: boolean) {
      enabled = on;
      try {
        storage.setItem(SPEECH_STORAGE_KEY, on ? 'on' : 'off');
      } catch {
        /* persistence unavailable: keep session state */
      }
      if (!on) this.cancel();
    },

    speakFinalized(segmentId: string, text: string, targetLang: Lang, speakerId?: number) {
      // OFF -> silence (AC-TTS-3); empty text -> nothing to say.
      if (!enabled || !text.trim()) return;
      // Dedupe: each finalized segment is spoken exactly once (AC-TTS-2),
      // independent of the speaker label (AC-12).
      if (spoken.has(segmentId)) return;
      spoken.add(segmentId);

      if (!synth) {
        // Web Speech API unsupported (rare): one-time hint, no crash.
        hintOnce(targetLang);
        return;
      }

      // Per-speaker voice mapping (issue #11): re-evaluated on EVERY speak
      // from the current voice list (never latched from an empty list).
      // Speaker 1 / no label => exactly the pre-#11 behavior: best voice,
      // baseline rate, no pitch offset (AC-14/AC-17).
      const perSpeaker = speakerId !== undefined && speakerId > 1;
      const ranked = perSpeaker ? rankEligibleVoices(targetLang) : [];
      const voice = perSpeaker
        ? (ranked.length >= 2
            ? ranked[(speakerId - 1) % ranked.length] // distinct voice per speaker (AC-7)
            : (ranked[0] ?? null)) // single voice: distinguish by pitch instead (AC-9)
        : pickVoice(targetLang);
      // Voice is re-picked on EVERY speak, so a fallback decision made while
      // the list was still loading is never latched. Hint only when the list
      // has genuinely loaded and has no eligible (local) voice (AC-TTS-6).
      if (!voice && shouldHint()) hintOnce(targetLang);

      const utterance = createUtterance(text, TARGET_LOCALES[targetLang]);
      utterance.voice = voice;
      if (voice) utterance.lang = voice.lang;
      // User base rate R (issue #18, AC-3/AC-5): resolved FRESH on every
      // speak (next-speak-only policy) — at the default this is byte-
      // identical to the pre-#18 fixed SPEAK_RATE. Pitch offsets below are
      // independent of the rate (pitch != rate).
      utterance.rate = options.getRate?.() ?? SPEAK_RATE;
      // Pitch offsets ONLY when voices cannot already distinguish the
      // speakers (single voice) or the speakers wrap past the voice count.
      if (
        perSpeaker &&
        (ranked.length < 2 || speakerId - 1 >= ranked.length)
      ) {
        utterance.pitch = speakerPitchFactor(speakerId);
      }
      try {
        synth.speak(utterance);
      } catch {
        /* speech can fail spuriously on some WebViews; never crash captions */
      }
    },

    cancel() {
      try {
        synth?.cancel();
      } catch {
        /* no-op when unsupported */
      }
    },

    hasVoiceFor(lang: Lang) {
      return pickVoice(lang) !== null;
    },

    reset() {
      spoken.clear();
      this.cancel();
    },
  };
}

function getGlobalSynth(): SpeechSynthesisLike | null {
  const g = globalThis as unknown as { speechSynthesis?: SpeechSynthesisLike };
  return g.speechSynthesis ?? null;
}

function defaultStorage(): SpeakerStorage {
  const g = globalThis as { localStorage?: SpeakerStorage };
  // In-memory fallback keeps the Speaker usable headless / when storage is
  // blocked (persistence then degrades to session-only, never crashes).
  return (
    g.localStorage ?? {
      getItem: () => null,
      setItem: () => undefined,
    }
  );
}

function defaultUtterance(text: string, lang: string): SpeechUtteranceLike {
  const ctor = (globalThis as unknown as { SpeechSynthesisUtterance?: new (t: string) => unknown })
    .SpeechSynthesisUtterance;
  const u = (ctor ? new ctor(text) : { text }) as SpeechUtteranceLike;
  u.text = text;
  u.lang = lang;
  u.rate = SPEAK_RATE;
  u.voice = null;
  return u;
}
