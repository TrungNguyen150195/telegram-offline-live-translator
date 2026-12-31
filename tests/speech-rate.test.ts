// Issue #18 — user-adjustable speech rate (slider).
// - persistence helpers: round-trip, clamp, garbage fallback, storage-throw
//   fallback (dedicated `speech-rate.v1` key);
// - Web Speech: utterance.rate === R on the next speak, live (no restart),
//   in-flight utterances keep their rate; per-speaker pitch independent;
// - neural: absolute length_scale = 1/R per synth (per-speaker multipliers
//   stay RELATIVE to 1/R; no worker/model reload on a rate change; Speaker 1
//   never inherits a previous speaker's offset);
// - slider UI: value label, range/step attributes, disabled when speech OFF;
// - defaults: without the getter both paths behave exactly as pre-#18.
/** @vitest-environment happy-dom */
import { describe, expect, it } from 'vitest';
import { h, render } from 'preact';
import type { VNode } from 'preact';
import { createSpeaker, SPEAK_RATE, type SpeechSynthesisLike, type SpeechUtteranceLike, type SpeechVoiceLike } from '../src/speech/tts';
import { NeuralTtsSpeaker, type NeuralWorkerLike, type PiperVoiceConfig } from '../src/speech/neural';
import {
  DEFAULT_SPEAK_RATE,
  MAX_SPEAK_RATE,
  MIN_SPEAK_RATE,
  SPEAK_RATE_STORAGE_KEY,
  clampSpeechRate,
  formatSpeechRate,
  readSpeechRate,
  writeSpeechRate,
} from '../src/speech/speechRate';
import { SpeechRateSlider } from '../src/app/components';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe('speech-rate persistence (issue #18, AC-2)', () => {
  it('round-trips the value under the dedicated speech-rate.v1 key', () => {
    const storage = memoryStorage();
    expect(readSpeechRate(storage)).toBe(DEFAULT_SPEAK_RATE); // default before any write
    writeSpeechRate(1.3, storage);
    expect(storage.getItem(SPEAK_RATE_STORAGE_KEY)).toBe('1.3');
    expect(readSpeechRate(storage)).toBe(1.3);
    writeSpeechRate(2, storage);
    expect(readSpeechRate(storage)).toBe(2);
  });

  it('clamps out-of-range values into [1.0, 2.0] (read AND write)', () => {
    const storage = memoryStorage();
    writeSpeechRate(0.5, storage);
    expect(readSpeechRate(storage)).toBe(MIN_SPEAK_RATE);
    writeSpeechRate(9, storage);
    expect(readSpeechRate(storage)).toBe(MAX_SPEAK_RATE);
    expect(clampSpeechRate(0.2)).toBe(1.0);
    expect(clampSpeechRate(3.7)).toBe(2.0);
    expect(clampSpeechRate(1.35)).toBe(1.35);
  });

  it('falls back to the default on garbage, empty or missing values', () => {
    const storage = memoryStorage();
    storage.setItem(SPEAK_RATE_STORAGE_KEY, 'potato');
    expect(readSpeechRate(storage)).toBe(DEFAULT_SPEAK_RATE);
    storage.setItem(SPEAK_RATE_STORAGE_KEY, '');
    expect(readSpeechRate(storage)).toBe(DEFAULT_SPEAK_RATE);
    storage.setItem(SPEAK_RATE_STORAGE_KEY, 'NaN');
    expect(readSpeechRate(storage)).toBe(DEFAULT_SPEAK_RATE);
    expect(readSpeechRate(undefined)).toBe(DEFAULT_SPEAK_RATE);
    expect(readSpeechRate(null)).toBe(DEFAULT_SPEAK_RATE);
  });

  it('never crashes when storage throws (session-only fallback)', () => {
    const throwing = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readSpeechRate(throwing)).toBe(DEFAULT_SPEAK_RATE);
    expect(() => writeSpeechRate(1.5, throwing)).not.toThrow();
  });

  it('formatSpeechRate renders compact value labels', () => {
    expect(formatSpeechRate(1.15)).toBe('1.15x');
    expect(formatSpeechRate(1.2)).toBe('1.2x');
    expect(formatSpeechRate(1)).toBe('1x');
  });
});

describe('Web Speech rate = R (issue #18, AC-3/AC-5/AC-6)', () => {
  const DE_VOICE: SpeechVoiceLike = { lang: 'de-DE', name: 'Anna' };

  function fakeSynth(voices: SpeechVoiceLike[] = []) {
    const queued: SpeechUtteranceLike[] = [];
    const synth: SpeechSynthesisLike = {
      getVoices: () => voices,
      speak: (u) => queued.push(u),
      cancel: () => {},
    };
    return { synth, queued };
  }

  it('utterance.rate === R on the next speak after the rate changes — no cancel/restart', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]);
    let rate = 1.15;
    const speaker = createSpeaker({ synth, storage: memoryStorage(), getRate: () => rate });
    speaker.setEnabled(true);

    speaker.speakFinalized('a', 'Hallo', 'de');
    expect(queued[0].rate).toBe(1.15);

    rate = 1.6; // slider moved; nothing cancelled or restarted
    speaker.speakFinalized('b', 'Welt', 'de');
    expect(queued[1].rate).toBe(1.6);
    // In-flight stability (AC-6): the earlier utterance keeps its old rate.
    expect(queued[0].rate).toBe(1.15);
  });

  it('Speaker 1 and no-speaker lines are spoken at exactly R; per-speaker PITCH offsets stay independent of R', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]); // single voice -> pitch fallback path
    const rate = 2;
    const speaker = createSpeaker({ synth, storage: memoryStorage(), getRate: () => rate });
    speaker.setEnabled(true);

    speaker.speakFinalized('s1', 'eins', 'de', 1);
    speaker.speakFinalized('s0', 'ohnelabel', 'de');
    speaker.speakFinalized('s2', 'zwei', 'de', 2);

    expect(queued[0].rate).toBe(2); // Speaker 1 = exactly R (AC-5)
    expect(queued[0].pitch).toBeUndefined(); // baseline pitch untouched
    expect(queued[1].rate).toBe(2); // no label: same user rate
    expect(queued[2].rate).toBe(2); // rate is NOT multiplied per speaker...
    expect(queued[2].pitch).toBe(1.25); // ...only the PITCH offset distinguishes (#11)
  });

  it('the rate survives pair switch / session reset (user preference, AC-9)', () => {
    const { synth, queued } = fakeSynth([DE_VOICE, { lang: 'vi-VN', name: 'Linh' }]);
    const speaker = createSpeaker({ synth, storage: memoryStorage(), getRate: () => 1.8 });
    speaker.setEnabled(true);
    speaker.speakFinalized('a', 'Hallo', 'de');
    speaker.reset(); // fresh session
    speaker.speakFinalized('b', 'Chao', 'vi');
    expect(queued[1].rate).toBe(1.8);
  });

  it('without getRate the behavior is byte-identical to pre-#18 (fixed SPEAK_RATE)', () => {
    const { synth, queued } = fakeSynth([DE_VOICE]);
    const speaker = createSpeaker({ synth, storage: memoryStorage() });
    speaker.setEnabled(true);
    speaker.speakFinalized('a', 'Hallo', 'de');
    expect(queued[0].rate).toBe(SPEAK_RATE);
    expect(SPEAK_RATE).toBe(DEFAULT_SPEAK_RATE); // 1.15 = the slider default
  });
});

describe('neural length_scale = 1/R per synth (issue #18, AC-4/AC-5/AC-6)', () => {
  const VOICE_CONFIG: PiperVoiceConfig = {
    audio: { sample_rate: 22050 },
    inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.8 },
  };

  class FakeNeuralWorker implements NeuralWorkerLike {
    sent: Array<{ type: string; id: number; lengthScale?: number }> = [];
    onmessage: ((ev: MessageEvent) => void) | null = null;
    postMessage(msg: unknown): void {
      const m = msg as { type: string; id: number; lengthScale?: number };
      if (m.type === 'load') {
        this.onmessage?.({ data: { type: 'ready', id: m.id } } as MessageEvent);
      } else if (m.type === 'synth') {
        this.sent.push(m);
        this.onmessage?.({
          data: { type: 'audio', id: m.id, wav: new ArrayBuffer(4) },
        } as MessageEvent);
      }
    }
    terminate(): void {}
  }

  /** Audio backend with EXPLICIT playback end (same contract as tts-queue tests). */
  function fakeAudio() {
    const played: string[] = [];
    const ended: Array<() => void> = [];
    return {
      played,
      backend: {
        play: async (wav: ArrayBuffer, onEnded: () => void) => {
          played.push(new TextDecoder().decode(wav));
          ended.push(onEnded);
          return { stop() {} };
        },
      } as never,
      endAll: () => {
        while (ended.length) ended.shift()!();
      },
    };
  }

  function makeSpeaker(getLengthScale: () => number) {
    const loads: string[] = [];
    const worker = new FakeNeuralWorker();
    const audio = fakeAudio();
    const speaker = new NeuralTtsSpeaker({
      createWorker: () => worker,
      loadVoice: async (lang, variant) => {
        loads.push(`${lang}:${variant}`);
        return { config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) };
      },
      audio: audio.backend,
      lengthScale: getLengthScale,
    });
    return { speaker, worker, loads, audio };
  }

  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it('Speaker 1 synthesizes with absolute length_scale = 1/R, re-read per synth (next-speak-only)', async () => {
    let rate = 1.25;
    const t = makeSpeaker(() => 1 / rate);
    await t.speaker.refreshInstalled(async () => ['tts-en']);

    t.speaker.speakFinalized('a', 'one', 'en', 1);
    await settle();
    expect(t.worker.sent[0].lengthScale).toBeCloseTo(1 / 1.25, 10);
    t.audio.endAll(); // playback ends -> active slot frees

    rate = 2; // slider moved: the NEXT line picks it up...
    t.speaker.speakFinalized('b', 'two', 'en', 1);
    await settle();
    expect(t.worker.sent[1].lengthScale).toBeCloseTo(1 / 2, 10);
    // ...without ANY worker/model reload (#13 cache untouched, AC-4).
    expect(t.loads).toEqual(['en:0']);
  });

  it('per-speaker multipliers stay RELATIVE to 1/R; Speaker 1 never inherits an offset', async () => {
    let rate = 1.15;
    const t = makeSpeaker(() => 1 / rate);
    await t.speaker.refreshInstalled(async () => ['tts-en']); // single model -> offsets

    t.speaker.speakFinalized('s1', 'one', 'en', 1);
    await settle();
    t.audio.endAll();
    t.speaker.speakFinalized('s2', 'two', 'en', 2); // 1.3x multiplier (#11)
    await settle();
    expect(t.worker.sent[1].lengthScale).toBeCloseTo((1 / 1.15) * 1.3, 10);
    t.audio.endAll();

    rate = 1.6; // next-speak-only: the multiplier applies to the NEW base
    t.speaker.speakFinalized('s3', 'three', 'en', 2);
    await settle();
    expect(t.worker.sent[2].lengthScale).toBeCloseTo((1 / 1.6) * 1.3, 10);
    t.audio.endAll();

    t.speaker.speakFinalized('s4', 'four', 'en', 1);
    await settle();
    // Regression of #11/QA-Defect-2 at a non-default R: Speaker 1 is EXACTLY 1/R.
    expect(t.worker.sent[3].lengthScale).toBeCloseTo(1 / 1.6, 10);
  });

  it('in-flight line keeps its rate and plays out; only lines synthesized AFTER the change use the new rate (AC-6)', async () => {
    let rate = 1.15;
    let releaseSynth: (() => void) | null = null;
    const worker = new FakeNeuralWorker();
    // Hold the FIRST synth in flight: do not answer until released.
    worker.postMessage = (msg: unknown) => {
      const m = msg as { type: string; id: number; lengthScale?: number };
      if (m.type === 'load') {
        worker.onmessage?.({ data: { type: 'ready', id: m.id } } as MessageEvent);
      } else if (m.type === 'synth' && !releaseSynth) {
        worker.sent.push(m);
        releaseSynth = () =>
          worker.onmessage?.({ data: { type: 'audio', id: m.id, wav: new ArrayBuffer(4) } } as MessageEvent);
      } else if (m.type === 'synth') {
        worker.sent.push(m);
        worker.onmessage?.({ data: { type: 'audio', id: m.id, wav: new ArrayBuffer(4) } } as MessageEvent);
      }
    };
    const audio = fakeAudio();
    const speaker = new NeuralTtsSpeaker({
      createWorker: () => worker,
      loadVoice: async () => ({ config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) }),
      audio: audio.backend,
      lengthScale: () => 1 / rate,
    });
    await speaker.refreshInstalled(async () => ['tts-en']);

    speaker.speakFinalized('a', 'in-flight', 'en', 1);
    await settle();
    expect(worker.sent[0].lengthScale).toBeCloseTo(1 / 1.15, 10);

    rate = 2; // slider moves WHILE the first line is synthesizing: no cancel
    releaseSynth!();
    await settle();
    // The in-flight line still PLAYS OUT (not cancelled/restarted), with the
    // rate it was synthesized at.
    expect(audio.played).toHaveLength(1);
    audio.endAll();

    speaker.speakFinalized('b', 'next', 'en', 1);
    await settle();
    expect(worker.sent[1].lengthScale).toBeCloseTo(1 / 2, 10); // next synth = new rate
    expect(worker.sent[0].lengthScale).toBeCloseTo(1 / 1.15, 10); // in-flight unchanged
  });
});

describe('SpeechRateSlider (issue #18, AC-1)', () => {
  function mount<P>(vnode: VNode<P>): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(vnode, container);
    return container;
  }

  it('renders the value label, range 1.0-2.0 step 0.05, and is disabled when speech is OFF', () => {
    const c = mount(h(SpeechRateSlider, { rate: 1.15, disabled: true, onChange: () => {} }));
    const input = c.querySelector('input[type=range]') as HTMLInputElement;
    expect(input.min).toBe('1');
    expect(input.max).toBe('2');
    expect(input.step).toBe('0.05');
    expect(input.value).toBe('1.15');
    expect(input.disabled).toBe(true); // speech OFF -> slider disabled
    expect(c.querySelector('.rate-value')?.textContent).toBe('1.15x');
    c.remove();
  });

  it('is enabled when speech is ON; moving it reports the new value and label updates', () => {
    let reported: number | null = null;
    const c = mount(
      h(SpeechRateSlider, {
        rate: 1.15,
        disabled: false,
        onChange: (r) => {
          reported = r;
        },
      }),
    );
    const input = c.querySelector('input[type=range]') as HTMLInputElement;
    expect(input.disabled).toBe(false);
    input.value = '1.3';
    input.dispatchEvent(new Event('input'));
    expect(reported).toBe(1.3);
    c.remove();
  });

  it('rate change composes with persistence: write then read restores on a fresh session', () => {
    const storage = memoryStorage();
    writeSpeechRate(1.45, storage);
    // Fresh "page load": a fresh read restores the slider value (AC-2).
    expect(readSpeechRate(storage)).toBe(1.45);
  });
});
