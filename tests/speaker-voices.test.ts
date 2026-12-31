// Issue #11 — per-speaker TTS voices (AC-7..AC-11, AC-13/14 non-regression):
// Web Speech multi-voice mapping, single-voice pitch/rate fallback, neural
// per-speaker models + length_scale, zero-cloud per speaker, stable mapping.
import { describe, expect, it, vi } from 'vitest';
import {
  createSpeaker,
  PER_SPEAKER_PITCH,
  SPEAK_RATE,
  speakerPitchFactor,
  type SpeechSynthesisLike,
  type SpeechUtteranceLike,
  type SpeechVoiceLike,
} from '../src/speech/tts';
import {
  NeuralTtsSpeaker,
  PER_SPEAKER_LENGTH_SCALE,
  createAdaptiveSpeaker,
  resolvePackSpeakerId,
  speakerLengthScaleFactor,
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

describe('Web Speech per-speaker voices (AC-7, AC-10, AC-14, AC-17)', () => {
  it('assigns DISTINCT installed local voices per speaker when >=2 exist (AC-7)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'eins', 'de', 1);
    speaker.speakFinalized('s2', 'zwei', 'de', 2);
    speaker.speakFinalized('s3', 'drei', 'de', 3); // wraps past the 2 voices
    expect(queued[0].voice?.name).toBe('Anna');
    expect(queued[1].voice?.name).toBe('Markus'); // distinct voice (AC-7)
    expect(queued[0].voice?.name).not.toBe(queued[1].voice?.name);
    // 3rd speaker wraps to voice 1 with a bounded pitch offset (AC-9 edge).
    expect(queued[2].voice?.name).toBe('Anna');
    expect(queued[2].pitch).toBeCloseTo(PER_SPEAKER_PITCH[2], 5);
  });

  it('Speaker 1 stays at baseline: best voice, rate 1.15, no pitch offset (AC-14)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'eins', 'de', 1);
    expect(queued[0].voice?.name).toBe('Anna'); // best voice = pre-#11 pick
    expect(queued[0].rate).toBe(SPEAK_RATE);
    expect(queued[0].pitch).toBeUndefined(); // untouched baseline
  });

  it('mapping is STABLE within a session: the same speaker gets the same voice (AC-10)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'eins', 'de', 2);
    speaker.speakFinalized('s2', 'zwei', 'de', 2);
    speaker.speakFinalized('s3', 'drei', 'de', 2);
    expect(queued.map((u) => u.voice?.name)).toEqual(['Markus', 'Markus', 'Markus']);
  });

  it('no speaker label => exactly the pre-#11 single-voice behavior (AC-4/AC-17)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'eins', 'de'); // diarization off / unassigned
    expect(queued[0].voice?.name).toBe('Anna');
    expect(queued[0].rate).toBe(SPEAK_RATE);
    expect(queued[0].pitch).toBeUndefined();
  });

  it('more speakers than voices: wraps to distinct voices + bounded pitch offsets (AC-9)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    for (let i = 1; i <= 4; i++) speaker.speakFinalized(`s${i}`, 'x', 'de', i);
    expect(queued[0].voice?.name).toBe('Anna'); // s1: baseline
    expect(queued[0].pitch).toBeUndefined();
    expect(queued[1].voice?.name).toBe('Markus'); // s2: distinct voice
    expect(queued[2].voice?.name).toBe('Anna'); // s3: wraps to voice 1...
    expect(queued[2].pitch).toBeCloseTo(PER_SPEAKER_PITCH[2], 5); // ...with pitch offset
    expect(queued[3].voice?.name).toBe('Markus');
    expect(queued[3].pitch).toBeCloseTo(PER_SPEAKER_PITCH[3], 5);
  });

  it('pitch offsets are bounded and intelligible (AC-9)', () => {
    for (const p of PER_SPEAKER_PITCH) {
      expect(p).toBeGreaterThan(0);
      expect(p).toBeLessThanOrEqual(1.5); // well inside Web Speech's 0..2
    }
    expect(PER_SPEAKER_PITCH[0]).toBe(1); // Speaker 1 baseline (AC-14)
    for (let s = 1; s <= 8; s++) {
      expect(speakerPitchFactor(s)).toBeGreaterThanOrEqual(0.7);
      expect(speakerPitchFactor(s)).toBeLessThanOrEqual(1.5);
    }
  });
});

describe('Web Speech single-voice fallback (AC-9)', () => {
  it('one usable voice: speakers 2+ keep the voice but get distinct pitch offsets; Speaker 1 untouched', () => {
    const { synth, queued } = fakeSynth([VI_ONE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'mot', 'vi', 1);
    speaker.speakFinalized('s2', 'hai', 'vi', 2);
    speaker.speakFinalized('s3', 'ba', 'vi', 3);
    expect(queued.map((u) => u.voice?.name)).toEqual(['Linh', 'Linh', 'Linh']);
    expect(queued[0].pitch).toBeUndefined(); // baseline (AC-14)
    expect(queued[1].pitch).toBeCloseTo(PER_SPEAKER_PITCH[1], 5);
    expect(queued[2].pitch).toBeCloseTo(PER_SPEAKER_PITCH[2], 5);
    expect(new Set(queued.map((u) => u.pitch)).size).toBe(3); // audibly distinct
    for (const u of queued) expect(u.rate).toBe(SPEAK_RATE); // rate feel unchanged
  });

  it('even with ZERO matching voices the per-speaker offsets never crash (AC-6/AC-9)', () => {
    const hints: string[] = [];
    const { synth, queued } = fakeSynth([DE_A]); // no vi voice
    const speaker = createSpeaker({ synth, storage: memoryStorage(), onHint: (m) => hints.push(m) });
    speaker.setEnabled(true);
    expect(() => speaker.speakFinalized('s1', 'x', 'vi', 2)).not.toThrow();
    expect(queued).toHaveLength(1);
    expect(queued[0].voice).toBeNull(); // fallback voice, never a network voice
    expect(hints).toHaveLength(1); // one-time hint, NOT once per speaker (AC-TTS-6)
    speaker.speakFinalized('s2', 'y', 'vi', 3);
    expect(hints).toHaveLength(1);
  });
});

describe('zero-cloud per speaker (AC-11)', () => {
  it('network voices are NEVER selected for any speaker', () => {
    const googleDe: SpeechVoiceLike = { lang: 'de-DE', name: 'Google Deutsch', localService: false };
    const { synth, queued } = fakeSynth([googleDe, DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    for (let i = 1; i <= 4; i++) speaker.speakFinalized(`s${i}`, 'x', 'de', i);
    for (const u of queued) {
      expect(u.voice?.name).not.toBe('Google Deutsch');
      expect(u.voice?.localService).not.toBe(false);
    }
    expect(new Set(queued.map((u) => u.voice?.name)).size).toBe(2); // only the 2 local ones
  });

  it('network-only match counts as no match for ANY speaker (fallback + hint)', () => {
    const googleDe: SpeechVoiceLike = { lang: 'de-DE', name: 'Google Deutsch', localService: false };
    const { synth, queued } = fakeSynth([googleDe]);
    const hints: string[] = [];
    const speaker = createSpeaker({ synth, storage: memoryStorage(), onHint: (m) => hints.push(m) });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'x', 'de', 2);
    expect(queued[0].voice).toBeNull();
    expect(hints).toHaveLength(1);
  });
});

describe('dedupe + reset semantics with speakers (AC-12, AC-13)', () => {
  it('a segment is spoken at most once regardless of speaker id (AC-TTS-2/AC-12)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('seg-1', 'Hallo', 'de', 2);
    speaker.speakFinalized('seg-1', 'Hallo', 'de', 2); // duplicate dispatch
    expect(queued).toHaveLength(1);
  });

  it('reset() clears dedupe + cancels; the fresh mapping starts at baseline again (AC-13)', () => {
    const { synth, queued } = fakeSynth([DE_A, DE_B]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('seg-1', 'Hallo', 'de', 2);
    speaker.reset(); // pair switch calls this (AC-13: mapping reset)
    speaker.speakFinalized('seg-1', 'Hallo', 'de', 2); // spoken again after reset
    expect(queued).toHaveLength(2);
    // Mapping is a pure function of (speakerId, current voices): the new
    // locale's own voice ranking applies from a clean slate (AC-16).
    expect(queued[1].voice?.name).toBe('Markus');
  });

  it('voice mapping re-evaluates on every speak (async voice list, never latched)', () => {
    const queued: SpeechUtteranceLike[] = [];
    let voices: SpeechVoiceLike[] = [DE_A];
    const synth: SpeechSynthesisLike = {
      getVoices: () => voices,
      speak: (u) => queued.push(u),
      cancel: () => undefined,
    };
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('s1', 'eins', 'de', 2);
    expect(queued[0].voice?.name).toBe('Anna'); // single voice + pitch offset
    expect(queued[0].pitch).toBeCloseTo(PER_SPEAKER_PITCH[1], 5);
    voices = [DE_A, DE_B]; // voiceschanged "fired"
    speaker.speakFinalized('s2', 'zwei', 'de', 2);
    expect(queued[1].voice?.name).toBe('Markus'); // now a real second voice
    expect(queued[1].pitch).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Neural path (AC-8, AC-9, AC-14)
// ---------------------------------------------------------------------------

const VOICE_CONFIG: PiperVoiceConfig = {
  audio: { sample_rate: 22050 },
  inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.8 },
};

class FakeNeuralWorker implements NeuralWorkerLike {
  sent: Array<{ type: string; id: number; text?: string; lengthScale?: number; speakerId?: number }> = [];
  onmessage: ((ev: MessageEvent<NeuralWorkerOutMsg>) => void) | null = null;
  postMessage(msg: unknown): void {
    const m = msg as { type: string; id: number; text?: string; lengthScale?: number; speakerId?: number };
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

function makeNeural(loadCalls?: Array<[Lang, number]>, speakerByVariant?: Record<number, number | undefined>) {
  const workers: FakeNeuralWorker[] = [];
  const { backend, played, endFirst } = fakeAudio();
  const speaker = new NeuralTtsSpeaker({
    createWorker: () => {
      const w = new FakeNeuralWorker();
      workers.push(w);
      return w;
    },
    loadVoice: async (lang, variant) => {
      loadCalls?.push([lang, variant]);
      return {
        config: structuredClone(VOICE_CONFIG),
        model: new ArrayBuffer(8),
        // Issue #22: multi-speaker packs return their per-pack speaker pin.
        speakerId: speakerByVariant ? speakerByVariant[variant] : undefined,
      };
    },
    audio: backend,
  });
  return { speaker, workers, played, endFirst };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Neural per-speaker voices (AC-8, AC-9, AC-14)', () => {
  it('multiple installed models: each speaker gets a DIFFERENT Piper model (AC-8)', async () => {
    const loadCalls: Array<[Lang, number]> = [];
    const { speaker, endFirst } = makeNeural(loadCalls);
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    expect(speaker.installedVoices('vi')).toBe(2);

    speaker.speakFinalized('s1', 'mot', 'vi', 1);
    await flush();
    endFirst(); // s1 playback ends
    speaker.speakFinalized('s2', 'hai', 'vi', 2);
    await flush();
    expect(loadCalls).toEqual([['vi', 0], ['vi', 1]]); // distinct models per speaker
  });

  it('every neural speak stays zero-network: bytes only from the ModelStore path', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { speaker } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    speaker.speakFinalized('s1', 'mot', 'vi', 2);
    await flush();
    expect(fetchSpy).not.toHaveBeenCalled(); // AC-11/AC-NTTS-1 per speaker
    fetchSpy.mockRestore();
  });

  it('single model: speakers 2+ are distinguished by bounded length_scale; Speaker 1 baseline (AC-9/AC-14)', async () => {
    const { speaker, workers, endFirst } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'mot', 'vi', 1);
    await flush();
    endFirst(); // s1 playback ends -> speaker free
    speaker.speakFinalized('s2', 'hai', 'vi', 2);
    await flush();
    endFirst();
    speaker.speakFinalized('s3', 'ba', 'vi', 3);
    await flush();
    const synths = workers[0].sent.filter((m) => m.type === 'synth');
    // Every synth now carries the ABSOLUTE length_scale (QA Defect 2 fix);
    // Speaker 1 gets exactly the base value (AC-14).
    expect(synths[0].lengthScale).toBeCloseTo(1 / SPEAK_RATE, 5);
    expect(synths[1].lengthScale).toBeCloseTo((1 / SPEAK_RATE) * PER_SPEAKER_LENGTH_SCALE[1], 5);
    expect(synths[2].lengthScale).toBeCloseTo((1 / SPEAK_RATE) * PER_SPEAKER_LENGTH_SCALE[2], 5);
  });

  it('length_scale factors are bounded and Speaker 1 is exactly 1.0 (AC-9/AC-14)', () => {
    expect(PER_SPEAKER_LENGTH_SCALE[0]).toBe(1);
    for (let s = 1; s <= 8; s++) {
      const f = speakerLengthScaleFactor(s);
      expect(f).toBeGreaterThanOrEqual(0.7);
      expect(f).toBeLessThanOrEqual(1.5);
    }
  });

  it('no speaker label => baseline variant 0 at the exact base length_scale (AC-4/AC-14)', async () => {
    const loadCalls: Array<[Lang, number]> = [];
    const { speaker, workers } = makeNeural(loadCalls);
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'mot', 'vi');
    await flush();
    expect(loadCalls).toEqual([['vi', 0]]);
    const synth = workers[0].sent.find((m) => m.type === 'synth')!;
    expect(synth.lengthScale).toBeCloseTo(1 / SPEAK_RATE, 5); // = loaded config value
  });

  // QA loop 1, Defect 2: the worker override MUTATES voice[0].inference, so
  // Speaker 1 inherited Speaker 2's offset when its synth omitted lengthScale.
  // The plan must now always send the ABSOLUTE value.
  it('QA Defect 2: Speaker 1 after Speaker 2 is back at the baseline length_scale (single model)', async () => {
    const { speaker, workers, endFirst } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'mot', 'vi', 2); // offset (1/1.15)*1.3
    await flush();
    endFirst();
    speaker.speakFinalized('s2', 'hai', 'vi', 1); // Speaker 1 = baseline
    await flush();
    const synths = workers[0].sent.filter((m) => m.type === 'synth');
    expect(synths[0].lengthScale).toBeCloseTo((1 / SPEAK_RATE) * 1.3, 5);
    expect(synths[1].lengthScale).toBeCloseTo(1 / SPEAK_RATE, 5); // QA repro: was 1.1304
  });

  it('QA Defect 2 wrap case: Speaker 1 after a wrapped offset speaker is at baseline (variant 0)', async () => {
    const loadCalls: Array<[Lang, number]> = [];
    const { speaker, workers, endFirst } = makeNeural(loadCalls);
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    speaker.speakFinalized('s1', 'mot', 'vi', 3); // wraps to variant 0 WITH offset
    await flush();
    endFirst();
    speaker.speakFinalized('s2', 'hai', 'vi', 1); // Speaker 1 on the SAME variant 0
    await flush();
    const synths = workers[0].sent.filter((m) => m.type === 'synth');
    expect(synths[0].lengthScale).toBeCloseTo((1 / SPEAK_RATE) * 0.8, 5); // speaker 3 factor
    expect(synths[1].lengthScale).toBeCloseTo(1 / SPEAK_RATE, 5); // QA repro: was 0.6957
  });

  it('worker-faithful fake (models the persistent inference mutation): no override ever sticks', async () => {
    // Mirrors the REAL worker's semantics: each synth REPLACES the config's
    // length_scale (the mutation persists); the main thread must therefore
    // send an ABSOLUTE value on EVERY synth or the last offset sticks.
    const applied: number[] = [];
    let loaded = 0;
    const { backend, endFirst } = fakeAudio();
    const speaker = new NeuralTtsSpeaker({
      createWorker: () => {
        const w = new FakeNeuralWorker();
        const origPost = w.postMessage.bind(w);
        w.postMessage = (msg: unknown) => {
          const m = msg as { type: string; text?: string; lengthScale?: number; config?: PiperVoiceConfig };
          if (m.type === 'load') loaded = m.config!.inference.length_scale;
          if (m.type === 'synth') applied.push(m.lengthScale ?? loaded);
          origPost(msg);
        };
        return w;
      },
      loadVoice: async () => ({ config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) }),
      audio: backend,
    });
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('a', 'x', 'vi', 2); // offset
    await flush();
    endFirst();
    speaker.speakFinalized('b', 'y', 'vi', 1); // baseline on the SAME worker
    await flush();
    endFirst();
    speaker.speakFinalized('c', 'z', 'vi'); // no label: baseline too
    await flush();
    expect(applied[0]).toBeCloseTo((1 / SPEAK_RATE) * 1.3, 5);
    expect(applied[1]).toBeCloseTo(1 / SPEAK_RATE, 5);
    expect(applied[2]).toBeCloseTo(1 / SPEAK_RATE, 5);
  });

  it('dedupe ignores the speaker label; queue/cancel semantics unchanged (AC-12/AC-13)', async () => {
    const { speaker, workers } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'mot', 'vi', 2);
    speaker.speakFinalized('s1', 'mot', 'vi', 2); // duplicate
    await flush();
    expect(workers[0].sent.filter((m) => m.type === 'synth')).toHaveLength(1);
  });

  it('variant pack id convention: tts-<lang> and tts-<lang>-<n+1>', async () => {
    const { neuralTtsPackId } = await import('../src/models/packIds');
    expect(neuralTtsPackId('vi')).toBe('tts-vi');
    expect(neuralTtsPackId('vi', 1)).toBe('tts-vi-2');
    expect(neuralTtsPackId('de', 2)).toBe('tts-de-3');
  });
});

// ---------------------------------------------------------------------------
// Issue #22 — multi-speaker pack per-speaker pins (AC-22.7.2/7.4/7.5)
// ---------------------------------------------------------------------------
describe('Multi-speaker pack speaker pins (issue #22, AC-22.7)', () => {
  it('vi multi-speaker packs: Speaker 1 -> variant 0 pin 0 (Ngọc Lan baseline); Speaker 2 -> variant 1 pin 2 (Quang Huy)', async () => {
    const loadCalls: Array<[Lang, number]> = [];
    const { speaker, workers, endFirst } = makeNeural(loadCalls, { 0: 0, 1: 2 });
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    speaker.speakFinalized('s1', 'mot', 'vi', 1);
    await flush();
    endFirst(); // s1 playback ends
    speaker.speakFinalized('s2', 'hai', 'vi', 2);
    await flush();
    expect(loadCalls).toEqual([['vi', 0], ['vi', 1]]); // variant selection UNCHANGED (AC-22.7.3)
    const load0 = workers[0].sent.find((m) => m.type === 'load')!;
    const load1 = workers[1].sent.find((m) => m.type === 'load')!;
    expect(load0.speakerId).toBe(0); // Speaker 1 baseline pin (AC-14 / AC-22.7.4)
    expect(load1.speakerId).toBe(2); // Quang Huy pin (audition winner)
    // Both vi packs serve the base rate on their own variant (no offset).
    const synth1 = workers[0].sent.find((m) => m.type === 'synth')!;
    const synth2 = workers[1].sent.find((m) => m.type === 'synth')!;
    expect(synth1.lengthScale).toBeCloseTo(1 / SPEAK_RATE, 5);
    expect(synth2.lengthScale).toBeCloseTo(1 / SPEAK_RATE, 5);
  });

  it('wrapped vi speakers keep the pack pin and get only the bounded length_scale offset (AC-22.7.4 wrapping)', async () => {
    const { speaker, workers, endFirst } = makeNeural(undefined, { 0: 0, 1: 2 });
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    speaker.speakFinalized('s1', 'mot', 'vi', 3); // (3-1) % 2 = 0 -> variant 0 + offset
    await flush();
    endFirst();
    speaker.speakFinalized('s2', 'hai', 'vi', 4); // (4-1) % 2 = 1 -> variant 1 + offset
    await flush();
    const synth3 = workers[0].sent.find((m) => m.type === 'synth')!;
    const synth4 = workers[1].sent.find((m) => m.type === 'synth')!;
    expect(synth3.lengthScale).toBeCloseTo((1 / SPEAK_RATE) * PER_SPEAKER_LENGTH_SCALE[2], 5);
    expect(synth4.lengthScale).toBeCloseTo((1 / SPEAK_RATE) * PER_SPEAKER_LENGTH_SCALE[3], 5);
    // Same pack speaker as the non-wrapped variant — only the rate differs.
    expect(workers[0].sent.find((m) => m.type === 'load')!.speakerId).toBe(0);
    expect(workers[1].sent.find((m) => m.type === 'load')!.speakerId).toBe(2);
  });

  it('packs WITHOUT a speaker pin send NO speakerId (de/en unchanged, AC-22.7.5)', async () => {
    const { speaker, workers } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-de', 'tts-de-2']);
    speaker.speakFinalized('s1', 'hallo', 'de', 2);
    await flush();
    const load = workers[0].sent.find((m) => m.type === 'load')!;
    expect(load.speakerId).toBeUndefined(); // pre-#22 behavior: engine-default speaker
  });

  it('resolvePackSpeakerId clamps/wraps out-of-range pins, never crashes (edge case 1)', () => {
    expect(resolvePackSpeakerId(undefined, 5)).toBeUndefined(); // no pin -> unchanged
    expect(resolvePackSpeakerId(2, 5)).toBe(2); // in range: pass-through
    expect(resolvePackSpeakerId(7, 5)).toBe(2); // wraps
    expect(resolvePackSpeakerId(-1, 5)).toBe(4); // wraps negative
    expect(resolvePackSpeakerId(2, undefined)).toBe(2); // unknown num_speakers: passthrough
    expect(resolvePackSpeakerId(3, 0)).toBe(3); // degenerate num_speakers: passthrough
  });
});

describe('AdaptiveSpeaker passes the speaker label through (AC-7/AC-8)', () => {
  it('neural available: label reaches the neural speaker', () => {
    const neuralCalls: Array<{ id: string; lang: Lang; speakerId?: number }> = [];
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
      installedVoices: () => 2,
      speakFinalized: (id: string, _t: string, lang: Lang, speakerId?: number) =>
        neuralCalls.push({ id, lang, speakerId }),
      cancel() {},
      reset() {},
      hasVoiceFor: () => true,
    } as unknown as NeuralTtsSpeaker;
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'x', 'vi', 2);
    expect(neuralCalls).toEqual([{ id: 's1', lang: 'vi', speakerId: 2 }]);
  });

  it('neural missing: label reaches the Web Speech fallback', () => {
    const webCalls: Array<{ id: string; speakerId?: number }> = [];
    const web = {
      enabled: true,
      setEnabled() {},
      hasVoiceFor: () => true,
      reset() {},
      cancel() {},
      speakFinalized: (id: string, _t: string, _l: Lang, speakerId?: number) =>
        webCalls.push({ id, speakerId }),
    } as never;
    const neural = {
      canSpeak: () => false,
      speakFinalized: () => {},
      cancel() {},
      reset() {},
      hasVoiceFor: () => false,
    } as unknown as NeuralTtsSpeaker;
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'x', 'vi', 3);
    expect(webCalls).toEqual([{ id: 's1', speakerId: 3 }]);
  });
});
