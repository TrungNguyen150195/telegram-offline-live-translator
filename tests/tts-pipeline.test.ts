// Issue #19 — pipelined synthesis (pre-roll depth 1), pre-roll epoch
// safety, plan lock, QUEUE_CAP 5 + eviction observability.
// Headless: slow controllable fake worker + fake audio backend with
// EXPLICIT playback end (same seams as the #13 queue suite).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NeuralTtsSpeaker,
  QUEUE_CAP,
  evictionCounter,
  type NeuralAudioBackend,
  type NeuralWorkerLike,
  type NeuralWorkerOutMsg,
  type PiperVoiceConfig,
} from '../src/speech/neural';

const VOICE_CONFIG: PiperVoiceConfig = {
  audio: { sample_rate: 22050 },
  inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.8 },
};

const wavOf = (text: string): ArrayBuffer =>
  new TextEncoder().encode(`wav:${text}`).buffer as ArrayBuffer;

/**
 * Controllable fake worker: synth replies can be HELD (slow Piper) and
 * released one by one, or failed (simulating a #16 guard rejection).
 */
class SlowFakeWorker implements NeuralWorkerLike {
  sent: Array<{ type: string; id: number; text?: string; lengthScale?: number }> = [];
  onmessage: ((ev: MessageEvent<NeuralWorkerOutMsg>) => void) | null = null;
  private held: Array<{ id: number; text: string }> = [];
  private texts = new Map<number, string>();
  holdSynth = false;
  failSynth = false;
  postMessage(msg: unknown): void {
    const m = msg as { type: string; id: number; text?: string };
    if (m.type === 'load') {
      this.onmessage?.({ data: { type: 'ready', id: m.id } } as MessageEvent);
      return;
    }
    if (m.type === 'synth') {
      this.sent.push({ type: m.type, id: m.id, text: m.text, lengthScale: (m as { lengthScale?: number }).lengthScale });
      this.texts.set(m.id, m.text ?? '');
      if (this.holdSynth) {
        this.held.push({ id: m.id, text: m.text ?? '' });
        return;
      }
      this.reply(m.id);
    }
  }
  reply(id: number): void {
    if (this.failSynth) {
      this.onmessage?.({ data: { type: 'error', id, message: 'guard: degenerate phoneme sequence' } } as MessageEvent);
    } else {
      this.onmessage?.({ data: { type: 'audio', id, wav: wavOf(this.texts.get(id) ?? '') } } as MessageEvent);
    }
  }
  releaseOne(): void {
    const h = this.held.shift();
    if (h) this.reply(h.id);
  }
  releaseAll(): void {
    while (this.held.length) this.releaseOne();
  }
  terminate(): void {}
}

interface Harness {
  speaker: NeuralTtsSpeaker;
  worker: SlowFakeWorker;
  played: string[];
  ended: Array<() => void>;
  stopped: number[];
  loads: string[];
}

function makeHarness(opts: { lengthScale?: () => number } = {}): Harness {
  const worker = new SlowFakeWorker();
  const played: string[] = [];
  const ended: Array<() => void> = [];
  const stopped: number[] = [];
  const loads: string[] = [];
  const speaker = new NeuralTtsSpeaker({
    createWorker: () => worker,
    loadVoice: async (lang, variant) => {
      loads.push(`${lang}:${variant}`);
      return { config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) };
    },
    audio: {
      play: async (wav, onEnded) => {
        played.push(new TextDecoder().decode(wav));
        ended.push(onEnded);
        return {
          stop: () => {
            stopped.push(played.length);
          },
        };
      },
    } as NeuralAudioBackend,
    lengthScale: opts.lengthScale,
  });
  return { speaker, worker, played, ended, stopped, loads };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

/** Drain a whole burst to `expected` played lines (bounded loop). */
async function drain(t: Harness, expected: number): Promise<void> {
  for (let i = 0; i < 100 && t.played.length < expected; i++) {
    await settle();
    t.ended.shift()?.();
  }
  await settle();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('issue #19: pipelined synthesis (pre-roll depth 1, AC-1/AC-2)', () => {
  it('the next line SYNTHESIZES while the current line PLAYS (synth posted before playback ends)', async () => {
    const t = makeHarness();
    await t.speaker.refreshInstalled(async () => ['tts-en']);
    t.worker.holdSynth = true;

    t.speaker.speakFinalized('n1', 'line-1', 'en');
    await settle();
    t.worker.releaseOne(); // line-1 wav -> playback starts
    await settle();
    expect(t.played).toEqual(['wav:line-1']); // line-1 is PLAYING

    t.speaker.speakFinalized('n2', 'line-2', 'en');
    await settle();
    // AC-1: line-2's synth is in flight BEFORE line-1's playback ended.
    expect(t.worker.sent.filter((m) => m.type === 'synth')).toHaveLength(2);
    expect(t.played).toEqual(['wav:line-1']); // playback has NOT ended

    // Playback ends -> line-2 plays from its STASHED wav...
    t.worker.holdSynth = false;
    t.worker.releaseOne(); // line-2 wav completes the pre-roll
    await settle();
    t.ended.shift()?.(); // line-1 playback ends
    await settle();
    // AC-2: playback of line-2 started with NO additional synth round-trip.
    expect(t.played).toEqual(['wav:line-1', 'wav:line-2']);
    expect(t.worker.sent.filter((m) => m.type === 'synth')).toHaveLength(2); // exactly one synth per line
  });

  it('a pre-roll still IN FLIGHT when the current playback ends plays right after its synth lands (no gap reintroduced, no second synth)', async () => {
    const t = makeHarness();
    await t.speaker.refreshInstalled(async () => ['tts-en']);
    t.worker.holdSynth = true;

    t.speaker.speakFinalized('n1', 'line-1', 'en');
    await settle();
    t.worker.releaseOne();
    await settle();
    expect(t.played).toEqual(['wav:line-1']);

    t.speaker.speakFinalized('n2', 'line-2', 'en'); // pre-roll synth HELD
    await settle();
    t.ended.shift()?.(); // line-1 ends while line-2 is still synthesizing
    await settle();
    expect(t.played).toEqual(['wav:line-1']); // nothing plays early, FIFO kept

    t.worker.releaseOne(); // line-2's synth lands -> plays immediately
    await settle();
    expect(t.played).toEqual(['wav:line-1', 'wav:line-2']);
    expect(t.worker.sent.filter((m) => m.type === 'synth')).toHaveLength(2);
  });
});

describe('issue #19: pre-roll epoch safety (AC-3)', () => {
  it('cancel() discards an in-flight pre-roll — its wav NEVER plays (no ghost audio)', async () => {
    const t = makeHarness();
    await t.speaker.refreshInstalled(async () => ['tts-en']);
    t.worker.holdSynth = true;

    t.speaker.speakFinalized('n1', 'line-1', 'en');
    await settle();
    t.worker.releaseOne();
    await settle();
    expect(t.played).toEqual(['wav:line-1']);

    t.speaker.speakFinalized('n2', 'line-2', 'en'); // pre-roll synth in flight
    await settle();
    t.speaker.cancel(); // Stop / pause / backgrounding / pair switch
    expect(t.stopped.length).toBeGreaterThan(0); // active playback stopped

    t.worker.holdSynth = false;
    t.worker.releaseAll(); // the pre-rolled wav arrives AFTER cancel
    await settle();
    expect(t.played).toEqual(['wav:line-1']); // dropped, never played

    // A fresh speak after cancel works normally.
    t.speaker.speakFinalized('n3', 'line-3', 'en');
    await settle();
    expect(t.played).toEqual(['wav:line-1', 'wav:line-3']);
  });

  it('reset() (pair switch) discards the pre-roll the same way', async () => {
    const t = makeHarness();
    await t.speaker.refreshInstalled(async () => ['tts-en']);
    t.worker.holdSynth = true;

    t.speaker.speakFinalized('n1', 'line-1', 'en');
    await settle();
    t.worker.releaseOne();
    await settle();
    t.speaker.speakFinalized('n2', 'line-2', 'en');
    await settle();
    t.speaker.reset();
    t.worker.releaseOne();
    await settle();
    expect(t.played).toEqual(['wav:line-1']); // pre-roll never played
  });
});

describe('issue #19: plan lock at synthesis start (AC-4)', () => {
  it('a pre-rolled line keeps the rate it was pre-rolled at; the next speak uses the new rate (#18 next-speak)', async () => {
    let rate = 1.15;
    const t = makeHarness({ lengthScale: () => 1 / rate });
    await t.speaker.refreshInstalled(async () => ['tts-en']);
    t.worker.holdSynth = true;

    t.speaker.speakFinalized('n1', 'line-1', 'en');
    await settle();
    t.worker.releaseOne(); // line-1 plays
    await settle();

    t.speaker.speakFinalized('n2', 'line-2', 'en'); // pre-roll STARTS here
    await settle();
    expect(t.worker.sent[1].lengthScale).toBeCloseTo(1 / 1.15, 10); // locked at pre-roll start

    rate = 2; // slider change WHILE line-1 plays / line-2 is pre-rolled
    t.worker.releaseOne(); // line-2 wav (locked plan) completes
    await settle();
    t.ended.shift()?.(); // line-1 ends -> line-2 plays with the LOCKED rate
    await settle();
    expect(t.played).toEqual(['wav:line-1', 'wav:line-2']);
    expect(t.worker.sent[1].lengthScale).toBeCloseTo(1 / 1.15, 10); // NOT mutated

    t.speaker.speakFinalized('n3', 'line-3', 'en'); // next speak after the change
    await settle();
    expect(t.worker.sent[2].lengthScale).toBeCloseTo(1 / 2, 10); // new rate applies
  });
});

describe('issue #19: cap 5 + eviction observability (AC-5/AC-6)', () => {
  it('QUEUE_CAP is 5; overflow evicts the OLDEST pending line — including the pre-rolled head', async () => {
    expect(QUEUE_CAP).toBe(5);
    const t = makeHarness();
    await t.speaker.refreshInstalled(async () => ['tts-en']);
    t.worker.holdSynth = true;

    t.speaker.speakFinalized('n1', 'line-1', 'en');
    await settle();
    t.worker.releaseOne();
    await settle(); // n1 playing

    t.speaker.speakFinalized('n2', 'line-2', 'en'); // pre-rolled head
    await settle();
    t.speaker.speakFinalized('n3', 'line-3', 'en'); // pending = 2
    t.speaker.speakFinalized('n4', 'line-4', 'en'); // pending = 3
    t.speaker.speakFinalized('n5', 'line-5', 'en'); // pending = 4 (cap reached)
    t.speaker.speakFinalized('n6', 'line-6', 'en'); // overflow -> evict the OLDEST pending (n2)
    await settle();
    // n2 was evicted OUT of its pre-roll: it must never play.
    expect(t.worker.sent.filter((m) => m.text === 'line-2')).toHaveLength(1); // its synth was issued but...

    // Release everything still held: n2's stale pre-roll synth completes but
    // finds NO pre-roll slot and NO active slot of its own -> dropped; n3
    // (the NEW pre-rolled head after the eviction) completes normally.
    t.worker.holdSynth = false;
    t.worker.releaseAll();
    await settle();

    // Drain the survivor burst: n1, then n3..n6.
    await drain(t, 5);
    expect(t.played).toEqual(['wav:line-1', 'wav:line-3', 'wav:line-4', 'wav:line-5', 'wav:line-6']);
    expect(t.played).not.toContain('wav:line-2');

    // AC-5/#13 un-poisoning: the evicted segment CAN be re-dispatched.
    t.speaker.speakFinalized('n2', 'line-2-retry', 'en');
    await settle();
    t.ended.shift()?.();
    await settle();
    expect(t.played).toEqual(['wav:line-1', 'wav:line-3', 'wav:line-4', 'wav:line-5', 'wav:line-6', 'wav:line-2-retry']);
  });

  it('every eviction increments the exported counter and emits a debug log (no user banner)', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const before = evictionCounter.total;
    const t = makeHarness();
    await t.speaker.refreshInstalled(async () => ['tts-en']);

    // Trigger overflow: 1 active + 4 pending, then one more.
    for (const [id, text] of [['a', 'a'], ['b', 'b'], ['c', 'c'], ['d', 'd'], ['e', 'e'], ['f', 'f']] as const) {
      t.speaker.speakFinalized(id, text, 'en');
    }
    await settle();
    await drain(t, 5);

    expect(evictionCounter.total).toBe(before + 1);
    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(String(debugSpy.mock.calls[0]?.[0])).toMatch(/segment=b/); // oldest pending
    expect(String(debugSpy.mock.calls[0]?.[0])).toMatch(/lang=en/);
  });
});

describe('issue #19: pre-roll failure composes with the #16 guard path (AC-7)', () => {
  it('a failed pre-roll falls back via onSynthesisError and never interrupts the playing line or the queue', async () => {
    const errors: Array<{ message: string; segmentId: string }> = [];
    const worker = new SlowFakeWorker();
    const played: string[] = [];
    const ended: Array<() => void> = [];
    const speaker = new NeuralTtsSpeaker({
      createWorker: () => worker,
      loadVoice: async () => ({ config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) }),
      audio: {
        play: async (wav, onEnded) => {
          played.push(new TextDecoder().decode(wav));
          ended.push(onEnded);
          return { stop() {} };
        },
      } as NeuralAudioBackend,
      onSynthesisError: (m, failed) => errors.push({ message: m, segmentId: failed.segmentId }),
    });
    await speaker.refreshInstalled(async () => ['tts-en']);

    speaker.speakFinalized('n1', 'line-1', 'en');
    await settle();
    expect(played).toEqual(['wav:line-1']); // n1 playing

    worker.failSynth = true; // simulate a guard rejection for the PRE-ROLL
    speaker.speakFinalized('n2', 'line-2', 'en'); // pre-rolled -> fails
    await settle();
    expect(errors).toEqual([{ message: 'guard: degenerate phoneme sequence', segmentId: 'n2' }]);
    expect(played).toEqual(['wav:line-1']); // the playing line was NOT interrupted

    // The queue continues on the active line's playback end.
    worker.failSynth = false;
    speaker.speakFinalized('n3', 'line-3', 'en');
    await settle();
    ended.shift()?.(); // n1 ends
    await settle();
    expect(played).toEqual(['wav:line-1', 'wav:line-3']);
  });
});

describe('issue #19: non-regression (#13 dedupe + worker cache under pipelining)', () => {
  it('dedupe still holds across pre-rolls; the per-variant cache is reused (no reload churn)', async () => {
    const t = makeHarness();
    await t.speaker.refreshInstalled(async () => ['tts-en', 'tts-en-2']);
    t.speaker.speakFinalized('s1', 'line-1', 'en', 1); // variant 0
    t.speaker.speakFinalized('s2', 'line-2', 'en', 2); // variant 1 (pre-rolled)
    t.speaker.speakFinalized('s1', 'line-1-dup', 'en', 1); // duplicate id: never spoken twice
    await drain(t, 2);
    expect(t.played).toEqual(['wav:line-1', 'wav:line-2']);
    expect(t.loads).toEqual(['en:0', 'en:1']); // each variant loaded exactly once (#13 cache)
  });
});
