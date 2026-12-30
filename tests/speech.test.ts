// Issue #7 — Speaker service (AC-TTS-1..6), headless with a fake
// speechSynthesis. Covers: speak-once with text/locale/voice, OFF = silence,
// dedupe by segment id, persistence, cancel paths, no-voice fallback + one-time hint.
import { describe, expect, it, vi } from 'vitest';
import {
  createSpeaker,
  SPEAK_RATE,
  SPEECH_STORAGE_KEY,
  TARGET_LOCALES,
  type SpeechSynthesisLike,
  type SpeechUtteranceLike,
  type SpeechVoiceLike,
} from '../src/speech/tts';

function fakeSynth(voices: SpeechVoiceLike[] = []) {
  const queued: SpeechUtteranceLike[] = [];
  let cancelCalls = 0;
  const synth: SpeechSynthesisLike = {
    getVoices: () => voices,
    speak: (u) => queued.push(u),
    cancel: () => {
      cancelCalls++;
    },
  };
  return { synth, queued, cancelCalls: () => cancelCalls };
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

const DE_VOICE: SpeechVoiceLike = { lang: 'de-DE', name: 'Anna' };
const VI_VOICE: SpeechVoiceLike = { lang: 'vi-VN', name: 'Linh' };

describe('Speaker (AC-TTS-2: speak finalized translations once, correct locale)', () => {
  it('speaks the translated text in the target locale with a matching voice', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);

    speaker.speakFinalized('seg-1', 'Guten Morgen', 'de');

    expect(queued).toHaveLength(1);
    expect(queued[0].text).toBe('Guten Morgen');
    expect(queued[0].lang).toBe('de-DE');
    expect(queued[0].voice?.lang).toBe('de-DE');
  });

  it('maps every target language to its locale (vi -> vi-VN, en -> en-US)', () => {
    const { synth, queued } = fakeSynth([VI_VOICE, DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);

    speaker.speakFinalized('a', 'Chao', 'vi');
    speaker.speakFinalized('b', 'Hello', 'en');

    expect(queued.map((u) => u.lang)).toEqual([TARGET_LOCALES.vi, TARGET_LOCALES.en]);
  });

  it('speaks each segment exactly once; repeat TRANSLATED for the same id does not re-speak', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);

    speaker.speakFinalized('seg-1', 'Hallo', 'de');
    speaker.speakFinalized('seg-1', 'Hallo', 'de'); // duplicate dispatch
    speaker.speakFinalized('seg-2', 'Welt', 'de');

    expect(queued.map((u) => u.text)).toEqual(['Hallo', 'Welt']);
  });

  it('prefix-matches voices when the exact locale is absent (de-AT voice for de)', () => {
    const { synth, queued } = fakeSynth([{ lang: 'de-AT', name: 'Viennese' }]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);

    speaker.speakFinalized('s', 'Servus', 'de');

    expect(queued[0].voice?.lang).toBe('de-AT');
    expect(queued[0].lang).toBe('de-AT');
  });

  it('speaks at the faster issue-#8 rate (AC-PT-6)', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);

    speaker.speakFinalized('s', 'Guten Morgen', 'de');

    expect(queued[0].rate).toBe(SPEAK_RATE);
    expect(SPEAK_RATE).toBeGreaterThan(1); // faster than the previous default
  });
});

describe('Speaker (AC-TTS-3: OFF = no speech)', () => {
  it('never speaks while disabled (default is off)', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });

    expect(speaker.enabled).toBe(false);
    speaker.speakFinalized('seg-1', 'Hallo', 'de');
    expect(queued).toHaveLength(0);
  });

  it('stops speaking after being turned off, and cancels in-flight speech', () => {
    const { synth, queued, cancelCalls } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.setEnabled(false);

    speaker.speakFinalized('seg-1', 'Hallo', 'de');
    expect(queued).toHaveLength(0);
    expect(cancelCalls()).toBe(1); // setEnabled(false) cancels in-flight speech
  });
});

describe('Speaker (AC-TTS-1: persistence)', () => {
  it('persists the toggle across "reloads" (new Speaker, same storage)', () => {
    const storage = memoryStorage();
    const first = createSpeaker({ synth: fakeSynth().synth, storage });
    first.setEnabled(true);

    const second = createSpeaker({ synth: fakeSynth().synth, storage });
    expect(second.enabled).toBe(true);
    expect(storage.getItem(SPEECH_STORAGE_KEY)).toBe('on');

    second.setEnabled(false);
    expect(createSpeaker({ synth: fakeSynth().synth, storage }).enabled).toBe(false);
  });

  it('uses the dedicated speech.v1 key (separate from transcripts/model keys)', () => {
    const storage = memoryStorage();
    const spy = vi.spyOn(storage, 'setItem');
    createSpeaker({ synth: fakeSynth().synth, storage }).setEnabled(true);
    expect(spy).toHaveBeenCalledWith(SPEECH_STORAGE_KEY, 'on');
  });
});

describe('Speaker (AC-TTS-4: cancel paths)', () => {
  it('cancel() calls speechSynthesis.cancel', () => {
    const { synth, cancelCalls } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.cancel();
    expect(cancelCalls()).toBe(1);
  });

  it('reset() cancels speech and clears the dedupe set (fresh session)', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('seg-1', 'Hallo', 'de');
    speaker.reset();
    speaker.speakFinalized('seg-1', 'Hallo', 'de'); // allowed again after reset
    expect(queued).toHaveLength(2);
  });

  it('never crashes when speechSynthesis is missing', () => {
    const hints: string[] = [];
    const speaker = createSpeaker({ synth: null, storage: memoryStorage(), onHint: (m) => hints.push(m) });
    speaker.setEnabled(true);
    expect(() => speaker.speakFinalized('s', 'x', 'de')).not.toThrow();
    expect(() => speaker.cancel()).not.toThrow();
    expect(hints).toHaveLength(1);
  });
});

describe('Speaker (AC-TTS-6: no-voice fallback + one-time hint)', () => {
  it('falls back to the default voice and hints exactly once per language', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]); // no Vietnamese voice
    const hints: string[] = [];
    const speaker = createSpeaker({ synth, storage: memoryStorage(), onHint: (m) => hints.push(m) });
    speaker.setEnabled(true);

    speaker.speakFinalized('v1', 'Xin chao', 'vi');
    speaker.speakFinalized('v2', 'Tam biet', 'vi'); // still no re-hint

    expect(queued).toHaveLength(2);
    expect(queued[0].voice).toBeNull(); // default (fallback) voice
    expect(queued[0].lang).toBe('vi-VN');
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatch(/vi-VN/);
  });

  it('hasVoiceFor reflects installed voices', () => {
    const { synth } = fakeSynth([VI_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    expect(speaker.hasVoiceFor('vi')).toBe(true);
    expect(speaker.hasVoiceFor('de')).toBe(false);
  });

  it('empty translated text is never spoken', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s', '   ', 'de');
    expect(queued).toHaveLength(0);
  });
});

// Bug: Chrome populates getVoices() ASYNCHRONOUSLY (empty at page load,
// 180 voices after voiceschanged). The first speaks therefore saw an empty
// list, used the fallback voice for e.g. Vietnamese text, and fired the
// no-voice hint spuriously. The voice must be re-picked on every speak and
// the hint deferred until the list has actually loaded.
describe('Speaker (async voice loading + local-voice preference, zero-cloud)', () => {
  /** Fake synth whose voice list populates later, with voiceschanged support. */
  function asyncFakeSynth() {
    const queued: SpeechUtteranceLike[] = [];
    let voices: SpeechVoiceLike[] = [];
    const listeners = new Set<() => void>();
    const synth: SpeechSynthesisLike = {
      getVoices: () => voices,
      speak: (u) => queued.push(u),
      cancel: () => undefined,
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    };
    return {
      synth,
      queued,
      setVoices(next: SpeechVoiceLike[]) {
        voices = next;
        for (const l of listeners) l(); // Chrome fires voiceschanged
      },
    };
  }

  it('(a) speaks with the fallback before voices load, then uses the vi voice once it arrives (no latching)', () => {
    const { synth, queued, setVoices } = asyncFakeSynth();
    const hints: string[] = [];
    const speaker = createSpeaker({
      synth,
      storage: memoryStorage(),
      onHint: (m) => hints.push(m),
      graceMs: 60_000, // voices arrive well within the grace period
    });
    speaker.setEnabled(true);

    speaker.speakFinalized('seg-1', 'Xin chao', 'vi');
    expect(queued).toHaveLength(1);
    expect(queued[0].voice).toBeNull(); // fallback — list still empty
    expect(hints).toHaveLength(0); // deferred, NOT fired on the empty list

    setVoices([VI_VOICE]);
    speaker.speakFinalized('seg-2', 'Tam biet', 'vi');
    expect(queued).toHaveLength(2);
    expect(queued[1].voice?.lang).toBe('vi-VN'); // re-picked, fallback not latched
    expect(hints).toHaveLength(0); // still no spurious hint
  });

  it('(b) fires the hint (once) only when the loaded list genuinely has no match', () => {
    const { synth, queued, setVoices } = asyncFakeSynth();
    const hints: string[] = [];
    const speaker = createSpeaker({ synth, storage: memoryStorage(), onHint: (m) => hints.push(m) });
    speaker.setEnabled(true);

    setVoices([DE_VOICE]); // list loaded, no Vietnamese voice
    speaker.speakFinalized('v1', 'Xin chao', 'vi');
    speaker.speakFinalized('v2', 'Tam biet', 'vi');

    expect(queued).toHaveLength(2);
    expect(queued[0].voice).toBeNull();
    expect(hints).toHaveLength(1); // exactly once
    expect(hints[0]).toMatch(/vi-VN/);
    expect(hints[0]).toMatch(/Manage Voices|Speech/); // actionable copy
  });

  it('(b2) empty list past the grace period still counts as "no voice" and hints once', () => {
    const { synth, queued } = asyncFakeSynth();
    const hints: string[] = [];
    let t = 1000;
    const speaker = createSpeaker({
      synth,
      storage: memoryStorage(),
      onHint: (m) => hints.push(m),
      graceMs: 2000,
      now: () => t,
    });
    speaker.setEnabled(true);

    speaker.speakFinalized('v1', 'Xin chao', 'vi'); // t=1000, within grace
    expect(hints).toHaveLength(0);
    t = 5000;
    speaker.speakFinalized('v2', 'Tam biet', 'vi'); // grace elapsed, list still empty
    expect(queued).toHaveLength(2);
    expect(hints).toHaveLength(1);
    t = 9000;
    speaker.speakFinalized('v3', 'Cam on', 'vi'); // never re-hints
    expect(hints).toHaveLength(1);
  });

  it('(d) prefers the LOCAL voice when local + network voices for the language both exist', () => {
    const googleVi: SpeechVoiceLike = { lang: 'vi-VN', name: 'Google Tiếng Việt', localService: false };
    const localVi: SpeechVoiceLike = { lang: 'vi-VN', name: 'Linh', localService: true };
    const { synth, queued } = fakeSynth([googleVi, localVi]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);

    speaker.speakFinalized('s', 'Xin chao', 'vi');
    expect(queued[0].voice?.name).toBe('Linh');
  });

  it('(e) a network-only voice for the language is treated as NO match (fallback + hint, never used)', () => {
    const googleVi: SpeechVoiceLike = { lang: 'vi-VN', name: 'Google Tiếng Việt', localService: false };
    const { synth, queued } = fakeSynth([googleVi]);
    const hints: string[] = [];
    const speaker = createSpeaker({ synth, storage: memoryStorage(), onHint: (m) => hints.push(m) });
    speaker.setEnabled(true);

    speaker.speakFinalized('s', 'Xin chao', 'vi');
    expect(queued[0].voice).toBeNull(); // network voice NOT used (AC-TTS-5)
    expect(hints).toHaveLength(1); // treated as no match
    expect(speaker.hasVoiceFor('vi')).toBe(false);
  });
});

// Voice quality (issue #7/#8 user feedback): macOS exposes enhanced/premium
// voices as separate entries ("Linh" vs "Linh (Enhanced)") — prefer them so
// the app automatically upgrades once the user installs one.
describe('Speaker (enhanced/premium voice preference)', () => {
  it('picks the Enhanced voice among two local vi voices', () => {
    const basic: SpeechVoiceLike = { lang: 'vi-VN', name: 'Linh', localService: true };
    const enhanced: SpeechVoiceLike = { lang: 'vi-VN', name: 'Linh (Enhanced)', localService: true };
    const { synth, queued } = fakeSynth([basic, enhanced]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);

    speaker.speakFinalized('s', 'Xin chao', 'vi');
    expect(queued[0].voice?.name).toBe('Linh (Enhanced)');
  });

  it('single basic voice keeps the existing behavior', () => {
    const { synth, queued } = fakeSynth([VI_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);

    speaker.speakFinalized('s', 'Xin chao', 'vi');
    expect(queued[0].voice?.name).toBe('Linh');
  });

  it('enhanced matching is case-insensitive (and covers Premium markers)', () => {
    const basic: SpeechVoiceLike = { lang: 'de-DE', name: 'Anna', localService: true };
    const enhanced: SpeechVoiceLike = { lang: 'de-DE', name: 'anna ENHANCED', localService: true };
    const premium: SpeechVoiceLike = { lang: 'de-DE', name: 'Markus (Premium)', localService: true };
    const { synth, queued } = fakeSynth([basic, enhanced]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'Hallo', 'de');
    expect(queued[0].voice?.name).toBe('anna ENHANCED');

    const { synth: synth2, queued: queued2 } = fakeSynth([basic, premium]);
    const speaker2 = createSpeaker({ synth: synth2, storage: memoryStorage() });
    speaker2.setEnabled(true);
    speaker2.speakFinalized('s2', 'Hallo', 'de');
    expect(queued2[0].voice?.name).toBe('Markus (Premium)');
  });
});
