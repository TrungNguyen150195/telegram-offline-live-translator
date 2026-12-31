// Issue #30 — single voice per language for ALL speakers: Web Speech uses
// the same best-ranked local voice + the same user rate R for every speaker
// (pitch is NEVER set); the neural path synthesizes every speaker with
// byte-identical parameters on a per-language worker (no variant dimension).
// Dedupe/reset/zero-cloud semantics retained.
import { describe, expect, it } from 'vitest';
import {
  createSpeaker,
  SPEAK_RATE,
  type SpeechSynthesisLike,
  type SpeechUtteranceLike,
  type SpeechVoiceLike,
} from '../src/speech/tts';
import {
  NeuralTtsSpeaker,
  createAdaptiveSpeaker,
  type NeuralAudioBackend,
  type NeuralWorkerLike,
  type NeuralWorkerOutMsg,
  type PiperVoiceConfig,
} from '../src/speech/neural';
import type { Lang } from '../src/shared/types';

function fakeSynth(voices: SpeechVoiceLike[] = []) {
  const queued: SpeechUtteranceLike[] = [];
  const synth: SpeechSynthesisLike = {
    getVoices: () => voices,
    speak: (u) => queued.push(u),
    cancel: () => undefined,
  };
  return { synth, queued };
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

const DE_A: SpeechVoiceLike = { lang: 'de-DE', name: 'Anna', localService: true };
const DE_B: SpeechVoiceLike = { lang: 'de-DE', name: 'Markus', localService: true };
const VI_ONE: SpeechVoiceLike = { lang: 'vi-VN', name: 'Linh', localService: true };

describe('Web Speech: ONE voice for all speakers (issue #30, AC-b)', () => {
  it('Speaker 1, Speaker 2 and Speaker 5 share the SAME best-ranked voice and rate', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    for (const id of ['s1', 's2', 's5']) {
      // (Pre-#30 these carried speaker labels 1/2/5; the label no longer
      // reaches TTS — the call signature is (segmentId, text, lang).)
      speaker.speakFinalized(id, 'eins', 'de');
    }
    // All speakers get the SAME voice (the best-ranked local one) — the
    // #11 multi-voice walk-down-the-ranking is gone.
    expect(queued.map((u) => u.voice?.name)).toEqual(['Anna', 'Anna', 'Anna']);
    for (const u of queued) expect(u.rate).toBe(SPEAK_RATE);
  });

  it('utterance.pitch is NEVER set for any speaker (no per-speaker offsets)', () => {
    const { synth, queued } = fakeSynth([VI_ONE]); // single-voice case pre-#30
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    for (let i = 1; i <= 4; i++) speaker.speakFinalized(`s${i}`, 'x', 'vi');
    for (const u of queued) expect(u.pitch).toBeUndefined();
  });

  it('even with MULTIPLE eligible voices installed no pitch offset is ever applied', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    for (let i = 1; i <= 6; i++) speaker.speakFinalized(`s${i}`, 'x', 'de');
    for (const u of queued) {
      expect(u.pitch).toBeUndefined();
      expect(u.voice?.name).toBe('Anna'); // always the best voice
    }
  });

  it('no speaker label => identical behavior (same voice, same rate)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'eins', 'de'); // diarization off / unassigned
    expect(queued[0].voice?.name).toBe('Anna');
    expect(queued[0].rate).toBe(SPEAK_RATE);
    expect(queued[0].pitch).toBeUndefined();
  });

  it('live rate R (#18) applies to the ONE voice on the next speak (next-speak-only)', () => {
    let rate = 1.15;
    const { synth, queued } = fakeSynth([DE_A]);
    const speaker = createSpeaker({ synth, storage: memoryStorage(), getRate: () => rate });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'eins', 'de');
    rate = 1.8; // slider moved
    speaker.speakFinalized('s2', 'zwei', 'de'); // another speaker: same R
    expect(queued[0].rate).toBeCloseTo(1.15, 5);
    expect(queued[1].rate).toBeCloseTo(1.8, 5);
    expect(queued[1].voice?.name).toBe('Anna');
  });
});

describe('zero-cloud for all speakers (AC-11 retained)', () => {
  it('network voices are NEVER selected for any speaker', () => {
    const googleDe: SpeechVoiceLike = { lang: 'de-DE', name: 'Google Deutsch', localService: false };
    const { synth, queued } = fakeSynth([googleDe, DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    for (let i = 1; i <= 4; i++) speaker.speakFinalized(`s${i}`, 'x', 'de');
    for (const u of queued) {
      expect(u.voice?.name).toBe('Anna'); // best LOCAL voice, same for all
      expect(u.voice?.localService).not.toBe(false);
    }
  });

  it('network-only match counts as no match for ANY speaker (fallback + hint)', () => {
    const googleDe: SpeechVoiceLike = { lang: 'de-DE', name: 'Google Deutsch', localService: false };
    const { synth, queued } = fakeSynth([googleDe]);
    const hints: string[] = [];
    const speaker = createSpeaker({ synth, storage: memoryStorage(), onHint: (m) => hints.push(m) });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'x', 'de');
    expect(queued[0].voice).toBeNull();
    expect(hints).toHaveLength(1);
  });

  it('even with ZERO matching voices nothing crashes; the hint stays one-time', () => {
    const hints: string[] = [];
    const { synth, queued } = fakeSynth([DE_A]); // no vi voice
    const speaker = createSpeaker({ synth, storage: memoryStorage(), onHint: (m) => hints.push(m) });
    speaker.setEnabled(true);
    expect(() => speaker.speakFinalized('s1', 'x', 'vi')).not.toThrow();
    expect(queued).toHaveLength(1);
    expect(queued[0].voice).toBeNull(); // fallback voice, never a network voice
    expect(hints).toHaveLength(1);
    speaker.speakFinalized('s2', 'y', 'vi');
    expect(hints).toHaveLength(1);
  });
});

describe('dedupe + reset semantics (AC-12, AC-13 retained)', () => {
  it('a segment is spoken at most once regardless of speaker id (AC-TTS-2/AC-12)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('seg-1', 'Hallo', 'de');
    speaker.speakFinalized('seg-1', 'Hallo', 'de'); // duplicate dispatch
    expect(queued).toHaveLength(1);
  });

  it('reset() clears dedupe + cancels; the segment can be spoken again (AC-13)', () => {
    const { synth, queued } = fakeSynth([DE_A]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('seg-1', 'Hallo', 'de');
    speaker.reset(); // pair switch calls this
    speaker.speakFinalized('seg-1', 'Hallo', 'de'); // spoken again after reset
    expect(queued).toHaveLength(2);
    expect(queued[1].voice?.name).toBe('Anna');
  });

  it('voice re-evaluates on every speak (async voice list, never latched)', () => {
    const queued: SpeechUtteranceLike[] = [];
    let voices: SpeechVoiceLike[] = [DE_A];
    const synth: SpeechSynthesisLike = {
      getVoices: () => voices,
      speak: (u) => queued.push(u),
      cancel: () => undefined,
    };
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'eins', 'de');
    expect(queued[0].voice?.name).toBe('Anna');
    voices = [DE_B, DE_A]; // voiceschanged "fired"; Markus now ranks first
    speaker.speakFinalized('s2', 'zwei', 'de');
    expect(queued[1].voice?.name).toBe('Markus'); // fresh pick, not latched
  });
});

// ---------------------------------------------------------------------------
// Neural path: every speaker gets byte-identical synthesis parameters (AC-b)
// ---------------------------------------------------------------------------

const VOICE_CONFIG: PiperVoiceConfig = {
  audio: { sample_rate: 22050 },
  inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.8 },
};

class FakeNeuralWorker implements NeuralWorkerLike {
  sent: Array<{ type: string; id: number; text?: string; lengthScale?: number; packId?: string }> = [];
  onmessage: ((ev: MessageEvent<NeuralWorkerOutMsg>) => void) | null = null;
  postMessage(msg: unknown): void {
    const m = msg as { type: string; id: number; text?: string; lengthScale?: number; packId?: string };
    this.sent.push(m);
    if (m.type === 'load') {
      this.onmessage?.({ data: { type: 'ready', id: m.id } } as MessageEvent);
    } else if (m.type === 'synth') {
      this.onmessage?.({
        data: { type: 'audio', id: m.id, wav: new TextEncoder().encode(`wav:${m.text}`).buffer as ArrayBuffer },
      } as MessageEvent);
    }
  }
  terminate(): void {}
}

function fakeAudio() {
  const played: string[] = [];
  const ended: Array<() => void> = [];
  const backend: NeuralAudioBackend = {
    play: async (wav, onEnded) => {
      played.push(new TextDecoder().decode(wav));
      ended.push(onEnded);
      return { stop() {} };
    },
  };
  return { backend, played, endFirst: () => ended.shift()?.() };
}

function makeNeural(loadCalls?: Lang[]) {
  const workers: FakeNeuralWorker[] = [];
  const { backend, played, endFirst } = fakeAudio();
  const speaker = new NeuralTtsSpeaker({
    createWorker: () => {
      const w = new FakeNeuralWorker();
      workers.push(w);
      return w;
    },
    loadVoice: async (lang) => {
      loadCalls?.push(lang);
      return { config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) };
    },
    audio: backend,
  });
  return { speaker, workers, played, endFirst };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Neural: one voice, one rate for all speakers (issue #30, AC-b)', () => {
  it('Speaker 1, 2 and 5 receive byte-identical synthesis parameters', async () => {
    const loads: Lang[] = [];
    const { speaker, workers, endFirst } = makeNeural(loads);
    await speaker.refreshInstalled(async () => ['tts-vi']);
    // Speaker labels 1, 2, 5 existed upstream of TTS pre-#30; the label no
    // longer reaches this module — the same parameters must result either way.
    for (const [i, sid] of [1, 2, 5].entries()) {
      void sid; // label deliberately NOT forwarded (issue #30)
      speaker.speakFinalized(`s${i + 1}`, 'mot', 'vi');
      await flush();
      endFirst(); // playback ends -> next line free to synthesize
    }
    // ONE worker for the language (no variant dimension), loaded once.
    expect(loads).toEqual(['vi']);
    expect(workers).toHaveLength(1);
    const synths = workers[0].sent.filter((m) => m.type === 'synth');
    expect(synths).toHaveLength(3);
    // Byte-identical: same absolute length_scale (= base 1/R) for all.
    expect(new Set(synths.map((m) => m.lengthScale))).toEqual(new Set([1 / SPEAK_RATE]));
  });

  it('per-language worker cache: one worker keyed by lang only; repeated speaks reuse it', async () => {
    const loads: Lang[] = [];
    const { speaker, workers, endFirst } = makeNeural(loads);
    await speaker.refreshInstalled(async () => ['tts-vi']);
    for (let i = 0; i < 3; i++) {
      speaker.speakFinalized(`s${i}`, 'mot', 'vi');
      await flush();
      endFirst();
    }
    expect(loads).toEqual(['vi']); // exactly one load for the whole session
    expect(workers).toHaveLength(1);
  });

  it('stale variant packs (tts-<lang>-2, pre-#30 installs) are INERT: refreshInstalled ignores them', async () => {
    const { speaker } = makeNeural();
    const stale = (['vi', 'de', 'en'] as const).map((l) => `${l}-2` as Lang);
    await speaker.refreshInstalled(async () => stale);
    expect(speaker.canSpeak('vi')).toBe(false);
    expect(speaker.canSpeak('de')).toBe(false);
    expect(speaker.canSpeak('en')).toBe(false);
    // The base pack alone enables the path.
    await speaker.refreshInstalled(async () => ['tts-vi']);
    expect(speaker.canSpeak('vi')).toBe(true);
  });

  it('no speaker label changes the plan; the base length_scale is always 1/R (#18)', async () => {
    const { speaker, workers } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'mot', 'vi');
    await flush();
    const synth = workers[0].sent.find((m) => m.type === 'synth')!;
    expect(synth.lengthScale).toBeCloseTo(1 / SPEAK_RATE, 5);
  });

  it('dedupe ignores the speaker label; queue/cancel semantics unchanged (AC-12/AC-13)', async () => {
    const { speaker, workers } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'mot', 'vi');
    speaker.speakFinalized('s1', 'mot', 'vi'); // duplicate
    await flush();
    expect(workers[0].sent.filter((m) => m.type === 'synth')).toHaveLength(1);
  });

  it('pack id convention: tts-<lang> only (no variant suffix)', async () => {
    const { neuralTtsPackId } = await import('../src/models/packIds');
    expect(neuralTtsPackId('vi')).toBe('tts-vi');
    expect(neuralTtsPackId('de')).toBe('tts-de');
    expect(neuralTtsPackId('en')).toBe('tts-en');
  });
});

describe('AdaptiveSpeaker: the label stops at the captions (issue #30)', () => {
  it('routes to the neural speaker WITHOUT a speaker argument', () => {
    const neuralCalls: Array<{ id: string; lang: Lang }> = [];
    const web = {
      enabled: true,
      setEnabled() {},
      hasVoiceFor: () => true,
      reset() {},
      cancel() {},
      speakFinalized() {},
    } as never;
    const neural = {
      canSpeak: () => true,
      speakFinalized: (id: string, _t: string, lang: Lang, ...rest: unknown[]) => {
        expect(rest).toEqual([]); // no speakerId forwarded
        neuralCalls.push({ id, lang });
      },
      cancel() {},
      reset() {},
      hasVoiceFor: () => true,
    } as unknown as NeuralTtsSpeaker;
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'x', 'vi');
    expect(neuralCalls).toEqual([{ id: 's1', lang: 'vi' }]);
  });

  it('neural missing: falls back to Web Speech (label not forwarded there either)', () => {
    const webCalls: Array<{ id: string; args: unknown[] }> = [];
    const web = {
      enabled: true,
      setEnabled() {},
      hasVoiceFor: () => true,
      reset() {},
      cancel() {},
      speakFinalized: (id: string, _t: string, _l: Lang, ...rest: unknown[]) =>
        webCalls.push({ id, args: rest }),
    } as never;
    const neural = {
      canSpeak: () => false,
      speakFinalized: () => {},
      cancel() {},
      reset() {},
      hasVoiceFor: () => false,
    } as unknown as NeuralTtsSpeaker;
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'x', 'vi');
    expect(webCalls).toEqual([{ id: 's1', args: [] }]);
  });
});
