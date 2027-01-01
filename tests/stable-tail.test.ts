/**
 * Issue #69 Part 3 — stable-tail captions (AC-ST-1..6), headless.
 *
 * The tinyasr partial event already separates stable (`open`) from unstable
 * (`tail`) words; the fix is ADDITIVE on the main-thread mapping only
 * (MappedPartial.stableText + the optional onPartial callback param) — the
 * worker message protocol and raw event semantics are UNTOUCHED. The mask
 * lives in the pipeline's PARTIAL dispatch; provisional translations are
 * unaffected (AC-ST-5). CI pins the flag default OFF (vitest.config.ts).
 */
import { describe, expect, it } from 'vitest';
import { mapTinyAsrEvents, wordsToText, type TinyAsrEvent } from '../src/asr/tinyasr';
import { MockAsrEngine, nextSegmentId } from '../src/asr/engine';
import { RealAsrEngine, type AsrWorkerLike, type AsrWorkerOutMsg } from '../src/asr/real';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import type { MtEngine } from '../src/mt/translator';
import type { Caption, Lang } from '../src/shared/types';
import { LatencyRecorder } from '../src/shared/latency';
import {
  STABLE_TAIL_FLAG_KEY,
  STABLE_TAIL_ENABLED_DEFAULT,
  isStableTailEnabled,
  setStableTailEnabled,
  type FlagStorage,
} from '../src/asr/stableTailFlag';

// ---------------------------------------------------------------------------
// Kill-switch flag (house pattern, AC-ST-1)
// ---------------------------------------------------------------------------
describe('stable-tail kill-switch flag (AC-ST-1)', () => {
  it('CI pins the build default OFF (VITE_ASR_STABLE_TAIL=off in vitest env)', () => {
    expect(STABLE_TAIL_ENABLED_DEFAULT).toBe(false);
    expect(isStableTailEnabled()).toBe(false);
  });

  it('storage override matrix: stored on/off wins; other values fall to the default', () => {
    const store = (v: string | null): FlagStorage => ({ getItem: () => v, setItem: () => undefined });
    expect(isStableTailEnabled(store('on'))).toBe(true);
    expect(isStableTailEnabled(store('off'))).toBe(false);
    expect(isStableTailEnabled(store('garbage'))).toBe(false);
    expect(isStableTailEnabled(store(null))).toBe(false);
    expect(isStableTailEnabled(null)).toBe(false);
    expect(STABLE_TAIL_FLAG_KEY).toBe('captions-stable-tail.v1');
  });

  it('setStableTailEnabled round-trips; a throwing storage never breaks the caller', () => {
    const backing = new Map<string, string>();
    const store: FlagStorage = { getItem: (k) => backing.get(k) ?? null, setItem: (k, v) => backing.set(k, v) };
    setStableTailEnabled(true, store);
    expect(isStableTailEnabled(store)).toBe(true);
    setStableTailEnabled(false, store);
    expect(isStableTailEnabled(store)).toBe(false);
    const throwing: FlagStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(() => isStableTailEnabled(throwing)).not.toThrow();
    expect(() => setStableTailEnabled(true, throwing)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// AC-ST-2 — the additive open/tail surface
// ---------------------------------------------------------------------------
describe('open/tail mapping (AC-ST-2)', () => {
  it('mapTinyAsrEvents surfaces stableText = the OPEN words additively', () => {
    const events: TinyAsrEvent[] = [
      {
        type: 'partial',
        open: [
          { text: 'hallo', start: 0.1, end: 0.5 },
          { text: 'welt', start: 0.6, end: 1.0 },
        ],
        tail: [{ text: 'wie g', start: 1.1, end: 1.4 }],
      },
    ];
    const mapped = mapTinyAsrEvents(events);
    expect(mapped.partials).toHaveLength(1);
    expect(mapped.partials[0].text).toBe('hallo welt wie g'); // joined text UNCHANGED
    expect(mapped.partials[0].stableText).toBe('hallo welt'); // the ADDITIVE split
  });

  it('an empty open part maps to an empty stableText (retention rule handles it)', () => {
    const mapped = mapTinyAsrEvents([{ type: 'partial', open: [], tail: [{ text: 'unstable' }] }]);
    expect(mapped.partials[0].text).toBe('unstable');
    expect(mapped.partials[0].stableText).toBe('');
  });

  it('a partial without a tail has stableText == text', () => {
    const mapped = mapTinyAsrEvents([{ type: 'partial', open: [{ text: 'stabil' }] }]);
    expect(mapped.partials[0].text).toBe('stabil');
    expect(mapped.partials[0].stableText).toBe('stabil');
  });

  it('wordsToText is untouched (the pinned #51-era helper)', () => {
    expect(wordsToText([{ text: 'hallo' }, { text: ',', join: true }, { text: 'welt' }])).toBe('hallo, welt');
  });
});

// ---------------------------------------------------------------------------
// Engine forwarding: real engine forwards the split; MockAsrEngine degrades
// ---------------------------------------------------------------------------
class FakeAsrWorker implements AsrWorkerLike {
  sent: Array<{ msg: unknown; transfer?: Transferable[] }> = [];
  terminated = false;
  onmessage: ((ev: MessageEvent<AsrWorkerOutMsg>) => void) | null = null;
  postMessage(msg: unknown): void {
    this.sent.push({ msg });
  }
  terminate(): void {
    this.terminated = true;
  }
  emit(data: AsrWorkerOutMsg): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

describe('engine forwarding (AC-ST-2)', () => {
  it('RealAsrEngine forwards the stable split to onPartial (additive 4th param)', () => {
    const worker = new FakeAsrWorker();
    const partials: Array<{ id: string; text: string; stableText?: string }> = [];
    const engine = new RealAsrEngine('de', {
      onPartial: (id, text, _at, stableText) => partials.push({ id, text, stableText }),
      onFinal: () => undefined,
    }, {
      createWorker: () => worker,
      wasmUrl: '/wasm/tinyasr.wasm',
      loadPackBytes: async () => new Uint8Array([1]),
      now: () => 5,
    });
    worker.emit({ type: 'ready' });
    worker.emit({
      type: 'events',
      events: [{ type: 'partial', open: [{ text: 'stabil' }], tail: [{ text: 'tail w' }] }],
    });
    expect(partials).toHaveLength(1);
    expect(partials[0].text).toBe('stabil tail w');
    expect(partials[0].stableText).toBe('stabil');
    engine.dispose();
  });

  it('MockAsrEngine never passes a split -> consumers degrade to full text', () => {
    const partials: Array<{ text: string; stableText?: string }> = [];
    const mock = new MockAsrEngine('de', {
      onPartial: (_id, text, _at, stableText) => partials.push({ text, stableText }),
      onFinal: () => undefined,
    });
    mock.feed(new Float32Array(4), 0);
    expect(partials[0].stableText).toBeUndefined();
    expect(nextSegmentId()).not.toBe(''); // the id counter still flows
  });
});

// ---------------------------------------------------------------------------
// AC-ST-3/4/5/6 — the pipeline mask
// ---------------------------------------------------------------------------
class SplitAsrEngine implements AsrEngine {
  cb!: AsrCallbacks;
  disposed = 0;
  constructor(public readonly language: Lang) {}
  feed(): void {}
  async reset(): Promise<void> {}
  dispose(): void {
    this.disposed += 1;
  }
  emitPartial(id: string, text: string, stableText?: string): void {
    this.cb.onPartial(id, text, 0, stableText);
  }
  emitFinal(id: string, text: string): void {
    this.cb.onFinal(id, text, null, null);
  }
}

function makePipeline(opts: { stableTail?: boolean; mt?: MtEngine } = {}) {
  const mt = opts.mt ?? {
    loadPair: async () => undefined,
    translate: async (text: string, from: Lang, to: Lang) =>
      text
        .split('\n')
        .map((line) => `${from}>${to}:${line}`)
        .join('\n'),
  };
  const engines: SplitAsrEngine[] = [];
  const pipeline = new AsrPipeline({
    getAsrEngine: (pair, _generation, cb) => {
      const engine = new SplitAsrEngine(pair.split('->')[0] as Lang);
      engine.cb = cb;
      engines.push(engine);
      return engine;
    },
    getMtEngine: async () => mt,
    latency: new LatencyRecorder(() => 0),
    onState: () => undefined,
    initialPair: 'de->vi',
    stableTail: opts.stableTail,
    onTranslated: () => undefined,
  });
  const caption = (id: string): Caption | undefined =>
    pipeline.getState().captions.find((c) => c.id === id);
  return { pipeline, engines, caption, mt };
}

describe('stable-tail mask in the pipeline (AC-ST-3/4/5)', () => {
  it('mask ON: the partial caption renders the STABLE text only; the tail is withheld', async () => {
    const { pipeline, engines, caption } = makePipeline({ stableTail: true });
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo welt wie g', 'hallo welt');
    await flushPipeline(pipeline);
    expect(caption('s1')?.sourceText).toBe('hallo welt'); // tail 'wie g' WITHHELD
    expect(caption('s1')?.isPartial).toBe(true);
  });

  it('empty-stable RETAINS the previously shown stable text (no empty flash)', async () => {
    const { pipeline, engines, caption } = makePipeline({ stableTail: true });
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo welt wie g', 'hallo welt');
    await flushPipeline(pipeline);
    engines[0].emitPartial('s1', 'wie geht es', ''); // all-unstable update
    await flushPipeline(pipeline);
    expect(caption('s1')?.sourceText).toBe('hallo welt'); // retained
    // stabilization: the previously-unstable words become the open part
    engines[0].emitPartial('s1', 'hallo welt wie geht es dir', 'hallo welt wie geht es dir');
    await flushPipeline(pipeline);
    expect(caption('s1')?.sourceText).toBe('hallo welt wie geht es dir');
  });

  it('empty-stable with NOTHING previously shown: no caption row, no wasted provisional pass', async () => {
    const { pipeline, engines, caption } = makePipeline({ stableTail: true });
    await pipeline.start();
    engines[0].emitPartial('s1', 'unstable tail', '');
    await flushPipeline(pipeline);
    expect(caption('s1')).toBeUndefined();
  });

  it('FINAL always supersedes the mask: the FULL finalized text renders in place (AC-ST-4)', async () => {
    const { pipeline, engines, caption } = makePipeline({ stableTail: true });
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo welt wie g', 'hallo welt');
    await flushPipeline(pipeline);
    engines[0].emitFinal('s1', 'Hallo welt wie geht es dir.');
    await flushPipeline(pipeline);
    expect(caption('s1')?.sourceText).toBe('Hallo welt wie geht es dir.');
    expect(caption('s1')?.isPartial).toBe(false);
    expect(caption('s1')?.translatedText).toBe('en>vi:de>en:Hallo welt wie geht es dir.');
  });

  it('mask OFF: byte-identical partial rendering (full text), with or without a split', async () => {
    for (const stableTail of [undefined, false]) {
      const { pipeline, engines, caption } = makePipeline({ stableTail });
      await pipeline.start();
      engines[0].emitPartial('s1', 'hallo welt wie g', 'hallo welt');
      await flushPipeline(pipeline);
      expect(caption('s1')?.sourceText).toBe('hallo welt wie g'); // unchanged
      engines[0].emitFinal('s1', 'Hallo welt.');
      await flushPipeline(pipeline);
      expect(caption('s1')?.sourceText).toBe('Hallo welt.');
    }
  });

  it('mask ON + an engine WITHOUT a split (undefined stableText) degrades to full text', async () => {
    const { pipeline, engines, caption } = makePipeline({ stableTail: true });
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo welt wie g', undefined);
    await flushPipeline(pipeline);
    expect(caption('s1')?.sourceText).toBe('hallo welt wie g');
  });

  it('provisional translations are UNAFFECTED: they still translate the FULL partial text (AC-ST-5)', async () => {
    const calls: Array<{ text: string; from: Lang; to: Lang }> = [];
    const mt = {
      loadPair: async () => undefined,
      translate: async (text: string, from: Lang, to: Lang) => {
        calls.push({ text, from, to });
        return `${from}>${to}:${text}`;
      },
    };
    const { pipeline, engines, caption } = makePipeline({ stableTail: true, mt });
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo welt wie g', 'hallo welt');
    await flushPipeline(pipeline);
    // the caption shows the stable text...
    expect(caption('s1')?.sourceText).toBe('hallo welt');
    // ...but the provisional MT translated the FULL text (pivot legs de->en->vi)
    expect(calls.map((c) => ({ text: c.text, from: c.from, to: c.to }))).toEqual([
      { text: 'hallo welt wie g', from: 'de', to: 'en' },
      { text: 'de>en:hallo welt wie g', from: 'en', to: 'vi' },
    ]);
    expect(caption('s1')?.provisionalTranslation).toBe('en>vi:de>en:hallo welt wie g');
  });
});

async function flushPipeline(_pipeline: AsrPipeline): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, 0));
}
