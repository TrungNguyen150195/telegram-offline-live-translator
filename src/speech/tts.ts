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
}

export interface Speaker {
  /** Persisted toggle state (AC-TTS-1). */
  readonly enabled: boolean;
  setEnabled(on: boolean): void;
  /** Speak one finalized translated segment; deduped by segment id. */
  speakFinalized(segmentId: string, text: string, targetLang: Lang): void;
  /** Stop in-flight speech immediately (AC-TTS-4). */
  cancel(): void;
  /** True when a voice matching the target language is installed. */
  hasVoiceFor(lang: Lang): boolean;
  /** Drop the spoken-segment dedupe state (fresh session, AC-8). */
  reset(): void;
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

  function pickVoice(lang: Lang): SpeechVoiceLike | null {
    if (!synth) return null;
    const locale = TARGET_LOCALES[lang].toLowerCase();
    const base = lang.toLowerCase();
    const voices = synth.getVoices() ?? [];
    if (voices.length > 0) voicesLoaded = true;
    // Zero-cloud (AC-TTS-5): never use network voices (localService ===
    // false, e.g. Chrome's server-backed "Google" voices). A network-only
    // match for the target language counts as NO match; among eligible
    // voices an explicitly local one is preferred.
    const eligible = voices.filter((v) => v.lang && v.localService !== false);
    const isLocal = (v: SpeechVoiceLike) => v.localService === true;
    // macOS lists enhanced/premium-quality voices (e.g. "Linh (Enhanced)")
    // as separate entries next to the basic one; prefer them for better
    // pronunciation (issue #7/#8 voice quality feedback). Matching is
    // case-insensitive and also covers "Premium"/"Elite" style markers.
    const isEnhanced = (v: SpeechVoiceLike) => /enhanced|premium|elite/i.test(v.name ?? '');
    const bestOf = (candidates: SpeechVoiceLike[]): SpeechVoiceLike | null =>
      candidates.find((v) => isLocal(v) && isEnhanced(v)) ??
      candidates.find(isEnhanced) ??
      candidates.find(isLocal) ??
      candidates[0] ??
      null;
    const exact = eligible.filter((v) => v.lang!.toLowerCase() === locale);
    const prefix = eligible.filter((v) => v.lang!.toLowerCase().startsWith(base));
    return bestOf(exact) ?? bestOf(prefix);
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

    speakFinalized(segmentId: string, text: string, targetLang: Lang) {
      // OFF -> silence (AC-TTS-3); empty text -> nothing to say.
      if (!enabled || !text.trim()) return;
      // Dedupe: each finalized segment is spoken exactly once (AC-TTS-2).
      if (spoken.has(segmentId)) return;
      spoken.add(segmentId);

      if (!synth) {
        // Web Speech API unsupported (rare): one-time hint, no crash.
        hintOnce(targetLang);
        return;
      }

      const voice = pickVoice(targetLang);
      // Voice is re-picked on EVERY speak, so a fallback decision made while
      // the list was still loading is never latched. Hint only when the list
      // has genuinely loaded and has no eligible (local) voice (AC-TTS-6).
      if (!voice && shouldHint()) hintOnce(targetLang);

      const utterance = createUtterance(text, TARGET_LOCALES[targetLang]);
      utterance.voice = voice;
      if (voice) utterance.lang = voice.lang;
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
