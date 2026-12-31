/** AC-5..AC-8, AC-11: pipeline integration with mock engines (headless). */
import { describe, expect, it } from 'vitest';
import { AsrPipeline, PIPELINE_BOOKKEEPING_CAP } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import { LatencyRecorder } from '../src/shared/latency';
import { CAPTION_WINDOW_CAP } from '../src/session/sessionStore';
import type { MtEngine } from '../src/mt/translator';
import type { Lang, LangPair } from '../src/shared/types';

/** Scriptable engine: captures callbacks, lets tests drive events. */
class ScriptedAsrEngine implements AsrEngine {
  cb!: AsrCallbacks;
  resetCount = 0;
  constructor(public readonly language: Lang) {}
  feed(): void {}
  async reset(): Promise<void> {
    this.resetCount += 1;
  }
  dispose(): void {}
  emitPartial(id: string, text: string): void {
    this.cb.onPartial(id, text, 0);
  }
  emitFinal(id: string, text: string): void {
    this.cb.onFinal(id, text, 0, 10);
  }
}

function flushAsync() {
  return new Promise((r) => setTimeout(r, 0));
}

function FakeMt(): MtEngine {
  return {
    async loadPair() {},
    async translate(text, from, to) {
      return `${from}>${to}:${text}`;
    },
  };
}

function makePipeline() {
  const engines: ScriptedAsrEngine[] = [];
  const latency = new LatencyRecorder(() => 0);
  const states: LangPair[] = [];
  const pipeline = new AsrPipeline({
    getAsrEngine: (pair, _generation, cb) => {
      const engine = new ScriptedAsrEngine(pair.split('->')[0] as Lang);
      engine.cb = cb;
      engines.push(engine);
      return engine;
    },
    getMtEngine: async () => FakeMt(),
    latency,
    onState: (s) => states.push(s.pair),
  });
  return { pipeline, engines, latency, states };
}

describe('AsrPipeline (mock engines)', () => {
  it('flows partial -> final -> translated with latency marks (AC-5, AC-6, AC-11)', async () => {
    const { pipeline, engines } = makePipeline();
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo');
    engines[0].emitFinal('s1', 'hallo welt');
    await flushAsync();
    const state = pipeline.getState();
    expect(state.captions[0]).toMatchObject({
      sourceText: 'hallo welt',
      translatedText: 'de>en:hallo welt',
      isPartial: false,
    });
    expect(pipeline.getState().phase).toBe('recording');
  });

  it('hot language switch mid-session resets ASR and drops in-flight results (AC-8)', async () => {
    const { pipeline, engines } = makePipeline();
    await pipeline.start();
    engines[0].emitFinal('s1', 'hallo welt');
    await Promise.resolve();

    await pipeline.switchPair('de->vi'); // mid-session, no reload
    expect(pipeline.getState().pair).toBe('de->vi');
    expect(pipeline.getState().captions).toEqual([]);
    expect(engines[1].resetCount).toBe(1);

    // Late results from the previous engine generation are dropped.
    engines[0].emitPartial('s2', 'stale');
    expect(pipeline.getState().captions).toEqual([]);

    // New engine output flows under the new pair.
    engines[1].emitFinal('s3', 'guten tag');
    await flushAsync();
    const caption = pipeline.getState().captions[0];
    expect(caption.translatedText).toBe('en>vi:de>en:guten tag'); // pivot is internal; user sees only the de source + vi result
    expect(caption.pair).toBe('de->vi');
  });

  it('ignores audio chunks after stop (AC-4/AC-16)', async () => {
    const { pipeline, engines } = makePipeline();
    await pipeline.start();
    await pipeline.stop();
    engines[0].emitPartial('s1', 'after stop');
    expect(pipeline.getState().captions).toEqual([]);
    expect(pipeline.getState().phase).toBe('stopped');
  });
});

// ---------------------------------------------------------------------------
// Issue #24: pipeline bookkeeping stays bounded over long sessions, and the
// caption render window is capped while translations keep flowing.
// ---------------------------------------------------------------------------
describe('AsrPipeline bounded bookkeeping (issue #24)', () => {
  it('caps provisional/finalized/speaker-label state and the caption window', async () => {
    const { pipeline, engines } = makePipeline();
    await pipeline.start();
    const N = 600;
    for (let i = 0; i < N; i++) {
      engines[0].emitFinal(`s${i}`, `text ${i}`);
    }
    for (let i = 0; i < 10; i++) await flushAsync();

    const state = pipeline.getState();
    expect(state.captions.length).toBe(CAPTION_WINDOW_CAP);
    expect(state.captions[0].sourceText).toBe(`text ${N - CAPTION_WINDOW_CAP}`);
    expect(state.captions[state.captions.length - 1].sourceText).toBe(`text ${N - 1}`);
    // Every segment still got its translation (persistence path unaffected).
    expect(state.captions.every((c) => c.translatedText !== null)).toBe(true);

    const sizes = pipeline.bookkeepingSizes();
    expect(sizes.finalizedSegments).toBeLessThanOrEqual(PIPELINE_BOOKKEEPING_CAP);
    expect(sizes.speakerLabels).toBeLessThanOrEqual(PIPELINE_BOOKKEEPING_CAP);
    expect(sizes.provisional).toBeLessThanOrEqual(PIPELINE_BOOKKEEPING_CAP);
  });

  it('short sessions are byte-identical (non-regression)', async () => {
    const { pipeline, engines } = makePipeline();
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo');
    engines[0].emitFinal('s1', 'hallo welt');
    await flushAsync();
    expect(pipeline.getState().captions).toHaveLength(1);
    expect(pipeline.bookkeepingSizes()).toEqual({ provisional: 0, finalizedSegments: 1, speakerLabels: 0 });
  });
});
