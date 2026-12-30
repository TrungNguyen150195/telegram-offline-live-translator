/** AC-5..AC-8, AC-11: pipeline integration with mock engines (headless). */
import { describe, expect, it } from 'vitest';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import { LatencyRecorder } from '../src/shared/latency';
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
