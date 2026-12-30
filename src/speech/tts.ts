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

export interface SpeakerOptions {
  /** Injectable speechSynthesis; null/undefined -> speech unsupported. */
  synth?: SpeechSynthesisLike | null;
  /** Injectable persistence (defaults to localStorage). */
  storage?: SpeakerStorage;
  /** Called ONCE when no voice matches the target language (AC-TTS-6 hint). */
  onHint?: (message: string) => void;
  /** Injectable clock-free factory for utterances (tests capture these). */
  createUtterance?: (text: string, lang: string) => SpeechUtteranceLike;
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
  `No ${locale} speech voice is installed on this device — speaking with the default voice instead. Install the ${locale} system voice for natural speech.`;

export function createSpeaker(options: SpeakerOptions = {}): Speaker {
  const synth = options.synth ?? (typeof globalThis !== 'undefined' ? getGlobalSynth() : null);
  const storage = options.storage ?? defaultStorage();
  const createUtterance =
    options.createUtterance ?? ((text: string, lang: string) => defaultUtterance(text, lang));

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
    const locale = TARGET_LOCALES[lang];
    const voices = synth.getVoices() ?? [];
    const base = lang.toLowerCase();
    return (
      voices.find((v) => v.lang?.toLowerCase() === locale.toLowerCase()) ??
      voices.find((v) => v.lang?.toLowerCase().startsWith(base)) ??
      null
    );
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
      if (!voice) hintOnce(targetLang); // fallback voice + one-time hint (AC-TTS-6)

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
  u.rate = 1;
  u.voice = null;
  return u;
}
