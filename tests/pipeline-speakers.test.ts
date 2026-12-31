// Issue #11 — diarization wiring in the AsrPipeline (AC-1..AC-6, AC-12..AC-16):
// speaker labels flow partial -> final -> caption -> onTranslated from the ONE
// captured stream, with the diarizer injectable like every other seam;
// OFF/absent diarizer keeps behavior byte-identical (AC-4).
import { describe, expect, it } from 'vitest';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import type { Diarizer } from '../src/asr/diarization';
import { LatencyRecorder } from '../src/shared/latency';
import type { MtEngine } from '../src/mt/translator';
import type { Lang, LangPair } from '../src/shared/types';
import { initialSessionState, reduceSession } from '../src/session/sessionStore';
import { createDiarizer } from '../src/asr/diarization';
import { requiredPackIds } from '../src/models/packIds';

const flush = (ms = 10) => new Promise((r) => setTimeout(r, ms));

/** Pure sine tone at the 16 kHz capture rate (strongly voiced). */
function tone16k(freqHz: number, seconds: number): Float32Array {
  const SR = 16_000;
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * freqHz * i) / SR);
  return out;
}

/** Scriptable engine: captures callbacks, lets tests drive events. */
class ScriptedAsrEngine implements AsrEngine {
  cb!: AsrCallbacks;
  constructor(public readonly language: Lang) {}
  feed(): void {}
  async reset(): Promise<void> {}
  dispose(): void {}
  emitPartial(id: string, text: string, ts = 0, speakerId?: number): void {
    this.cb.onPartial(id, text, ts, speakerId);
  }
  emitFinal(id: string, text: string, startMs = 0, endMs = 10, speakerId?: number): void {
    this.cb.onFinal(id, text, startMs, endMs, speakerId);
  }
}

function FakeMt(): MtEngine {
  return {
    loadPair: async () => {},
    translate: async (text, from, to) => `${from}>${to}:${text}`,
  };
}

/** Controllable fake diarizer (the injectable seam, like the ASR fakes). */
function fakeDiarizer(labels: Array<number | null>) {
  const observed: Array<{ len: number; ts: number }> = [];
  const assigned: Array<[number, number]> = [];
  let resets = 0;
  const diarizer: Diarizer = {
    observe(samples, ts) {
      observed.push({ len: samples.length, ts });
    },
    assign(startMs, endMs) {
      assigned.push([startMs, endMs]);
      return labels.shift() ?? null;
    },
    reset() {
      resets += 1;
    },
  };
  return { diarizer, observed, assigned, resets: () => resets };
}

function setup(opts: {
  labels?: Array<number | null>;
  initialPair?: LangPair;
  /** Attach the lazy diarizer factory (Defect 3: enable mid-session). */
  useFactory?: boolean;
} = {}) {
  const engines: ScriptedAsrEngine[] = [];
  const translated: Array<{ id: string; text: string; pair: LangPair; speakerId?: number }> = [];
  const fake = fakeDiarizer(opts.labels ?? []);
  const pipeline = new AsrPipeline({
    initialPair: opts.initialPair ?? 'de->en',
    getAsrEngine: (pair, _generation, cb) => {
      const engine = new ScriptedAsrEngine(pair.split('->')[0] as Lang);
      engine.cb = cb;
      engines.push(engine);
      return engine;
    },
    getMtEngine: async () => FakeMt(),
    latency: new LatencyRecorder(() => 0),
    onState: () => {},
    onTranslated: (id, text, pair, speakerId) => translated.push({ id, text, pair, speakerId }),
    diarizer: opts.labels ? fake.diarizer : null,
    createDiarizer: opts.useFactory ? () => createDiarizer() : undefined,
  });
  return { pipeline, engines, translated, fake };
}

describe('AsrPipeline diarization (AC-1, AC-2, AC-3)', () => {
  it('feeds the diarizer from the SAME audio chunks — one stream, no second capture (AC-1)', async () => {
    const t = setup({ labels: [1] });
    await t.pipeline.start();
    t.pipeline.handleAudioChunk({ samples: new Float32Array(1024), timestampMs: 0 });
    t.pipeline.handleAudioChunk({ samples: new Float32Array(512), timestampMs: 32 });
    expect(t.fake.observed).toEqual([
      { len: 1024, ts: 0 },
      { len: 512, ts: 32 },
    ]);
  });

  it('labels partial AND final captions with the diarized speaker (AC-2)', async () => {
    const t = setup({ labels: [2] });
    await t.pipeline.start();
    t.engines[0].emitPartial('s1', 'guten');
    t.engines[0].emitFinal('s1', 'guten tag');
    await flush();
    const captions = t.pipeline.getState().captions;
    expect(captions[0].speakerId).toBe(2);
    expect(captions[0].isPartial).toBe(false);
  });

  it('the label is assigned ONCE per segment and reused partial -> final (one dominant label)', async () => {
    const t = setup({ labels: [1, 99] }); // 99 would poison the final if reassigned
    await t.pipeline.start();
    t.engines[0].emitPartial('s1', 'guten');
    t.engines[0].emitPartial('s1', 'guten tag');
    t.engines[0].emitFinal('s1', 'guten tag');
    await flush();
    const captions = t.pipeline.getState().captions;
    expect(captions[0].speakerId).toBe(1); // cached from the first partial
    expect(t.fake.assigned).toHaveLength(1); // never re-assigned mid-segment
  });

  it('the same speaker keeps the same label across segments (AC-3)', async () => {
    const t = setup({ labels: [1, null, 1] }); // 2nd segment: no evidence -> keep going
    await t.pipeline.start();
    t.engines[0].emitFinal('s1', 'eins');
    await flush();
    t.engines[0].emitFinal('s2', 'zwei');
    await flush();
    t.engines[0].emitFinal('s3', 'drei');
    await flush();
    const captions = t.pipeline.getState().captions;
    expect(captions.map((c) => c.speakerId)).toEqual([1, null, 1]);
  });

  it('start() resets the diarizer (labels may restart after Stop/Start, AC-3)', async () => {
    const t = setup({ labels: [1] });
    await t.pipeline.start();
    t.engines[0].emitFinal('s1', 'eins');
    await flush();
    await t.pipeline.stop();
    const resetsAfterStop = t.fake.resets();
    await t.pipeline.start();
    expect(t.fake.resets()).toBe(resetsAfterStop + 1);
  });
});

describe('AsrPipeline diarization OFF (AC-4: byte-identical behavior)', () => {
  it('no diarizer + toggle never enabled => no labels at all', async () => {
    const t = setup(); // labels undefined -> diarizer null, gate OFF
    await t.pipeline.start();
    t.engines[0].emitPartial('s1', 'guten');
    t.engines[0].emitFinal('s1', 'guten tag');
    await flush();
    const captions = t.pipeline.getState().captions;
    expect(captions[0].speakerId).toBeNull();
    expect(captions[0].translatedText).toBe('de>en:guten tag'); // MT path unchanged
    expect(t.translated[0].speakerId).toBeUndefined(); // TTS single voice
  });

  it('toggle OFF suppresses even engine-provided speaker hints (master gate)', async () => {
    const t = setup(); // gate OFF (no diarizer injected)
    await t.pipeline.start();
    t.engines[0].emitFinal('s1', 'eins', 0, 10, 3); // engine KNOWS the speaker
    await flush();
    expect(t.pipeline.getState().captions[0].speakerId).toBeNull(); // still no label
  });

  it('engine speakerId hints pass through when diarization is ON but has no evidence', async () => {
    const t = setup({ labels: [null] }); // gate ON, diarizer yields nothing
    await t.pipeline.start();
    t.engines[0].emitFinal('s1', 'eins', 0, 10, 3);
    await flush();
    expect(t.pipeline.getState().captions[0].speakerId).toBe(3);
  });

  it('setDiarizationEnabled(false) mid-session: REAL diarizer stops labeling (QA Defect 1)', async () => {
    const SR = 16_000;
    const tone = (f: number, sec: number) => {
      const o = new Float32Array(Math.round(sec * SR));
      for (let i = 0; i < o.length; i++) o[i] = 0.3 * Math.sin((2 * Math.PI * f * i) / SR);
      return o;
    };
    const engines: ScriptedAsrEngine[] = [];
    const pipeline = new AsrPipeline({
      getAsrEngine: (pair, _g, cb) => {
        const engine = new ScriptedAsrEngine(pair.split('->')[0] as Lang);
        engine.cb = cb;
        engines.push(engine);
        return engine;
      },
      getMtEngine: async () => FakeMt(),
      latency: new LatencyRecorder(() => 0),
      onState: () => {},
      diarizer: createDiarizer(), // the REAL heuristics, like production
    });
    await pipeline.start();
    pipeline.handleAudioChunk({ samples: tone(120, 1), timestampMs: 0 });
    engines[0].emitFinal('s1', 'eins', 0, 1000);
    await flush();
    expect(pipeline.getState().captions[0].speakerId).toBe(1);

    pipeline.setDiarizationEnabled(false);
    // Audio keeps flowing (the diarizer must NOT observe it anymore)...
    pipeline.handleAudioChunk({ samples: tone(220, 1), timestampMs: 1000 });
    engines[0].emitFinal('s2', 'zwei', 1000, 2000);
    await flush();
    expect(pipeline.getState().captions[1].speakerId).toBeNull(); // QA repro: was 1
  });

  it('setDiarizationEnabled(false): the diarizer stops being consulted at ALL (fake gate proof)', async () => {
    const t = setup({ labels: [1, 2] });
    await t.pipeline.start();
    t.pipeline.handleAudioChunk({ samples: new Float32Array(64), timestampMs: 0 });
    const observedWhileOn = t.fake.observed.length;
    expect(observedWhileOn).toBe(1);

    t.pipeline.setDiarizationEnabled(false);
    t.pipeline.handleAudioChunk({ samples: new Float32Array(64), timestampMs: 32 });
    t.pipeline.handleAudioChunk({ samples: new Float32Array(64), timestampMs: 64 });
    expect(t.fake.observed).toHaveLength(observedWhileOn); // no further observe()
    t.engines[0].emitFinal('s1', 'x'); // assign() must not be consulted either
    await flush();
    expect(t.fake.assigned).toHaveLength(0);
    expect(t.pipeline.getState().captions[0].speakerId).toBeNull();
  });

  it('setDiarizationEnabled(true) mid-session: labels activate even though the session started OFF (QA Defect 3)', async () => {
    const t = setup({ useFactory: true }); // diarizer null at creation
    await t.pipeline.start();
    t.engines[0].emitFinal('s1', 'eins');
    await flush();
    expect(t.pipeline.getState().captions[0].speakerId).toBeNull(); // OFF at start

    t.pipeline.setDiarizationEnabled(true); // factory attaches a fresh diarizer
    // Audio must flow after enabling (a fresh diarizer has no evidence yet).
    t.pipeline.handleAudioChunk({ samples: tone16k(120, 0.5), timestampMs: 0 });
    t.engines[0].emitFinal('s2', 'zwei', 0, 500);
    await flush();
    expect(t.pipeline.getState().captions[1].speakerId).toBe(1); // labels now flow
  });

  it('a diarizer THROW degrades gracefully: caption renders without a label (AC-6)', async () => {
    const boom: Diarizer = {
      observe: () => {
        throw new Error('dsp exploded');
      },
      assign: () => {
        throw new Error('dsp exploded');
      },
      reset: () => {
        throw new Error('dsp exploded');
      },
    };
    const engines: ScriptedAsrEngine[] = [];
    const pipeline = new AsrPipeline({
      getAsrEngine: (pair, _g, cb) => {
        const engine = new ScriptedAsrEngine(pair.split('->')[0] as Lang);
        engine.cb = cb;
        engines.push(engine);
        return engine;
      },
      getMtEngine: async () => FakeMt(),
      latency: new LatencyRecorder(() => 0),
      onState: () => {},
      diarizer: boom,
    });
    await pipeline.start();
    expect(() =>
      pipeline.handleAudioChunk({ samples: new Float32Array(16), timestampMs: 0 }),
    ).not.toThrow();
    engines[0].emitFinal('s1', 'eins');
    await flush();
    const captions = pipeline.getState().captions;
    expect(captions).toHaveLength(1); // caption flow intact
    expect(captions[0].speakerId).toBeNull(); // no label, no crash (AC-6)
  });
});

describe('AsrPipeline diarization: zero-network + stale-event gating (AC-6, AC-15, AC-16)', () => {
  it('stale (post-switch) finals never reach the diarizer or onTranslated (AC-8/AC-15)', async () => {
    const t = setup({ labels: [1, 2] });
    await t.pipeline.start();
    t.engines[0].emitFinal('s1', 'hallo');
    await t.pipeline.switchPair('de->vi'); // generation bump, captions cleared
    await flush(30);
    // the old engine emits a late final -> must be dropped entirely
    t.engines[0].emitFinal('s2', 'verspaetet');
    await flush();
    expect(t.pipeline.getState().captions).toEqual([]);
    expect(t.translated).toEqual([]); // stale segment never spoken
    // diarizer was reset exactly once by switchPair (old labels never leak, AC-16)
    expect(t.fake.resets()).toBeGreaterThanOrEqual(1);
  });

  it('switchPair resets labels: the new pair labels from scratch (AC-16)', async () => {
    const t = setup({ labels: [3, 1] });
    await t.pipeline.start();
    t.engines[0].emitFinal('s1', 'eins');
    await flush();
    const resetsBefore = t.fake.resets();
    await t.pipeline.switchPair('en->de');
    expect(t.fake.resets()).toBe(resetsBefore + 1);
    t.engines[1].emitFinal('s2', 'one');
    await flush();
    expect(t.pipeline.getState().captions[0].speakerId).toBe(1); // fresh mapping
  });

  it('provisional/partial timing is unaffected by labeling (AC-15): partials still stream', async () => {
    const t = setup({ labels: [1] });
    await t.pipeline.start();
    t.engines[0].emitPartial('s1', 'guten');
    t.engines[0].emitPartial('s1', 'guten morgen');
    const captions = t.pipeline.getState().captions;
    expect(captions).toHaveLength(1);
    expect(captions[0].isPartial).toBe(true);
    expect(captions[0].speakerId).toBe(1); // labeled without delaying the partial
  });
});

describe('End-to-end: REAL diarizer + pipeline (AC-1, AC-3, AC-17)', () => {
  const SR = 16_000;
  function tone(freqHz: number, seconds: number): Float32Array {
    const n = Math.round(seconds * SR);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * freqHz * i) / SR);
    return out;
  }

  it('two alternating synthetic speakers get stable distinct labels; single-speaker is Speaker 1', async () => {
    const engines: ScriptedAsrEngine[] = [];
    const translated: Array<{ id: string; speakerId?: number }> = [];
    const pipeline = new AsrPipeline({
      getAsrEngine: (pair, _g, cb) => {
        const engine = new ScriptedAsrEngine(pair.split('->')[0] as Lang);
        engine.cb = cb;
        engines.push(engine);
        return engine;
      },
      getMtEngine: async () => FakeMt(),
      latency: new LatencyRecorder(() => 0),
      onState: () => {},
      onTranslated: (id, _t, _p, speakerId) => translated.push({ id, speakerId }),
      diarizer: createDiarizer(), // the production heuristics, no mocks
    });
    await pipeline.start();

    // Segment 1: ~1 s of a 120 Hz voice, chunked like the worklet feeds.
    const feed = (samples: Float32Array, ts: number) =>
      pipeline.handleAudioChunk({ samples, timestampMs: ts });
    feed(tone(120, 1), 0);
    engines[0].emitFinal('s1', 'eins', 0, 1000);
    await flush();

    // Segment 2: a clearly higher voice (220 Hz).
    feed(tone(220, 1), 1000);
    engines[0].emitFinal('s2', 'zwei', 1000, 2000);
    await flush();

    // Segment 3: the first voice returns -> SAME label (AC-3).
    feed(tone(120, 1), 2000);
    engines[0].emitFinal('s3', 'drei', 2000, 3000);
    await flush();

    const captions = pipeline.getState().captions;
    expect(captions.map((c) => c.speakerId)).toEqual([1, 2, 1]);
    // TTS hook carries the same identity per segment (single voice for
    // Speaker 1's segments — AC-17).
    expect(translated.map((t) => t.speakerId)).toEqual([1, 2, 1]);
  });
});

describe('AC-5: no diarization pack exists in the required-pack gate', () => {
  it('requiredPackIds never includes a diarization pack (session start never blocks)', () => {
    for (const pair of ['de->en', 'en->de', 'de->vi', 'vi->de'] as const) {
      const ids = requiredPackIds(pair);
      expect(ids.some((id) => id.includes('diar') || id.includes('speaker'))).toBe(false);
    }
  });
});

describe('Session reducer carries speakerId (AC-2/AC-3 data path)', () => {
  it('PARTIAL sets the label; FINAL keeps it; TRANSLATED preserves it', () => {
    let s = initialSessionState('de->en');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0, speakerId: 2 });
    expect(s.captions[0].speakerId).toBe(2);
    s = reduceSession(s, { type: 'FINAL', segmentId: 's1', text: 'hallo welt', pair: 'de->en', generation: 0, speakerId: 2 });
    expect(s.captions[0].speakerId).toBe(2);
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's1', translatedText: 'hello', generation: 0 });
    expect(s.captions[0].speakerId).toBe(2); // survives the translation update
  });

  it('a FINAL without a label keeps the partial label (null never erases)', () => {
    let s = initialSessionState('de->en');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0, speakerId: 1 });
    s = reduceSession(s, { type: 'FINAL', segmentId: 's1', text: 'hallo welt', pair: 'de->en', generation: 0, speakerId: null });
    expect(s.captions[0].speakerId).toBe(1);
  });

  it('no speakerId anywhere => label stays null (AC-4 byte-identical state)', () => {
    let s = initialSessionState('de->en');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'FINAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0 });
    expect(s.captions[0].speakerId).toBeNull();
  });
});
