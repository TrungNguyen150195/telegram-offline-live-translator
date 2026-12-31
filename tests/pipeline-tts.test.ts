// Issue #7: the pipeline reports finalized TRANSLATED captions exactly once
// (onTranslated) and never for partials or stale events — the TTS speaker
// hooks onto exactly this seam (AC-TTS-2, AC-8).
import { describe, expect, it } from 'vitest';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import { LatencyRecorder } from '../src/shared/latency';
import type { Lang, LangPair } from '../src/shared/types';

const flush = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const translated: Array<{ id: string; text: string; pair: LangPair }> = [];
  const partials: string[] = [];
  let cb!: AsrCallbacks;
  const engines: Array<{ pair: LangPair; engine: AsrEngine }> = [];

  const pipeline = new AsrPipeline({
    initialPair: 'de->vi',
    getAsrEngine: (pair, _gen, callbacks) => {
      const engine: AsrEngine = { language: pair.split('->')[0] as Lang, feed: () => {}, reset: async () => {}, dispose: () => {} };
      cb = callbacks;
      engines.push({ pair, engine });
      return engine;
    },
    getMtEngine: async () => ({
      loadPair: async () => undefined,
      translate: async (text, from, to) => `${from}>${to}:${text}`,
    }),
    latency: new LatencyRecorder(() => 0),
    onState: () => {},
    onTranslated: (id, text, pair) => {
      translated.push({ id, text, pair });
    },
  });

  const emitPartial = (id: string, text: string) => cb.onPartial(id, text, 0);
  const emitFinal = (id: string, text: string) => cb.onFinal(id, text, 0, 10);
  return { pipeline, translated, partials, emitPartial, emitFinal, engines };
}

describe('pipeline -> TTS seam (onTranslated)', () => {
  it('fires once per finalized translated segment with the right id, text, and pair', async () => {
    const t = setup();
    await t.pipeline.start();

    t.emitPartial('seg-1', 'Guten');
    t.emitPartial('seg-1', 'Guten Morgen');
    await flush();
    t.emitFinal('seg-1', 'Guten Morgen');
    await flush();

    // partials are never reported for speech
    expect(t.partials).toEqual([]);
    expect(t.translated).toEqual([
      { id: 'seg-1', text: 'en>vi:de>en:Guten Morgen', pair: 'de->vi' },
    ]);
  });

  it('never fires for stale events after a pair switch (AC-8)', async () => {
    const t = setup();
    await t.pipeline.start();

    // final arrives, translation in flight; switch happens mid-translation
    t.emitFinal('seg-1', 'hallo');
    await t.pipeline.switchPair('vi->de');
    await flush(30);

    expect(t.translated).toEqual([]); // stale result dropped, never spoken
    expect(t.engines.map((e) => e.pair)).toEqual(['de->vi', 'vi->de']);
  });

  it('reports each distinct segment once (two finals -> two events)', async () => {
    const t = setup();
    await t.pipeline.start();
    t.emitFinal('seg-1', 'eins');
    await flush();
    // next final from a fresh segment id (the ASR engine rotates ids)
    t.emitFinal('seg-2', 'zwei');
    await flush();

    expect(t.translated.map((r) => r.id)).toEqual(['seg-1', 'seg-2']);
  });
});
