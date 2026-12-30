// Regression (real-browser E2E): selecting a pair BEFORE pressing Start was
// lost — the pipeline hardcoded 'de->en' as its initial state and
// App.switchPair is a no-op before the first Start (pipelineRef is null), so
// every finalized segment translated to English (de->vi selected) or would
// echo the source (vi->de selected). The pipeline must start with the
// user's selected pair.
import { describe, expect, it } from 'vitest';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import { LatencyRecorder } from '../src/shared/latency';
import type { MtEngine } from '../src/mt/translator';
import type { Lang, LangPair } from '../src/shared/types';

const flush = (ms = 10) => new Promise((r) => setTimeout(r, ms));

interface MtRecorder extends MtEngine {
  calls: Array<{ from: Lang; to: Lang; text: string }>;
}

function recordingMt(): MtRecorder {
  const rec: MtRecorder = {
    calls: [],
    async loadPair() {},
    async translate(text, from, to) {
      rec.calls.push({ from, to, text });
      return `${from}>${to}:${text}`;
    },
  };
  return rec;
}

function setup(initialPair?: LangPair) {
  const emittedPairs: LangPair[] = [];
  const asrLangs: Lang[] = [];
  const mt = recordingMt();
  let cb!: AsrCallbacks;
  let last: ReturnType<AsrPipeline['getState']> | null = null;

  const pipeline = new AsrPipeline({
    ...(initialPair ? { initialPair } : {}),
    getAsrEngine: (pair, _generation, callbacks) => {
      emittedPairs.push(pair);
      asrLangs.push(pair.split('->')[0] as Lang);
      cb = callbacks;
      const engine: AsrEngine = {
        language: pair.split('->')[0] as Lang,
        feed: () => {},
        reset: async () => {},
        dispose: () => {},
      };
      return engine;
    },
    getMtEngine: async () => mt,
    latency: new LatencyRecorder(() => 0),
    onState: (s) => {
      last = s;
    },
  });
  return {
    pipeline,
    emittedPairs,
    asrLangs,
    mt,
    state: () => last as ReturnType<AsrPipeline['getState']>,
    emitFinal: (text: string) => cb.onFinal('seg-1', text, 0, 10),
  };
}

describe('AsrPipeline honors the pre-Start pair selection (initialPair)', () => {
  it('(a) initialPair de->vi: ASR bound to de->vi, finals translate de->en then en->vi', async () => {
    const t = setup('de->vi');
    await t.pipeline.start();

    expect(t.emittedPairs).toEqual(['de->vi']);
    expect(t.state().pair).toBe('de->vi');

    t.emitFinal('Guten Morgen, wie geht es dir?');
    await flush();

    expect(t.mt.calls.map((c) => [c.from, c.to])).toEqual([
      ['de', 'en'],
      ['en', 'vi'],
    ]);
    expect(t.mt.calls[1].text).toBe('de>en:Guten Morgen, wie geht es dir?');
    const caption = t.state().captions[0];
    expect(caption.translatedText).toBe('en>vi:de>en:Guten Morgen, wie geht es dir?');
    expect(caption.isPartial).toBe(false);
  });

  it('(b) initialPair vi->de: ASR source is vi, MT pivots vi->en->de', async () => {
    const t = setup('vi->de');
    await t.pipeline.start();

    expect(t.emittedPairs).toEqual(['vi->de']);
    expect(t.asrLangs).toEqual(['vi']);

    t.emitFinal('Xin chao');
    await flush();

    expect(t.mt.calls.map((c) => [c.from, c.to])).toEqual([
      ['vi', 'en'],
      ['en', 'de'],
    ]);
    expect(t.state().captions[0].translatedText).toBe('en>de:vi>en:Xin chao');
  });

  it('(c) default (no initialPair) stays de->en for backwards compatibility', async () => {
    const t = setup();
    await t.pipeline.start();

    expect(t.emittedPairs).toEqual(['de->en']);
    expect(t.state().pair).toBe('de->en');
    expect(t.asrLangs).toEqual(['de']);

    t.emitFinal('Hallo');
    await flush();
    expect(t.mt.calls).toEqual([{ from: 'de', to: 'en', text: 'Hallo' }]);
  });

  it('(d) hot switchPair still overrides the initial pair (AC-8 unchanged)', async () => {
    const t = setup('de->en');
    await t.pipeline.start();
    await t.pipeline.switchPair('de->vi');

    expect(t.emittedPairs).toEqual(['de->en', 'de->vi']);
    expect(t.state().pair).toBe('de->vi');
    expect(t.state().generation).toBe(1);

    t.emitFinal('neu');
    await flush();
    expect(t.mt.calls.map((c) => [c.from, c.to])).toEqual([
      ['de', 'en'],
      ['en', 'vi'],
    ]);
  });
});
