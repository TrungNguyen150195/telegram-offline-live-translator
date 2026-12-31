// Regression (real-browser crash): de->vi / vi->de translation crashed with
// "Translation model for en->en not loaded". Root cause: the pipeline runs the
// standalone translateWithTimings over the engine it gets from getMt() — if
// that engine is itself pivot-aware (PivotTranslator), each hop re-ran
// pivotPath, and pivotPath blindly inserted the English pivot for en->vi /
// en->de hops, producing the degenerate ['en', 'en', 'vi'] path with a
// nonexistent en->en model. These tests pin the exact app topology.
import { describe, expect, it } from 'vitest';
import { PivotTranslator, translateWithTimings, type MtEngine } from '../src/mt/translator';
import { pivotPath } from '../src/shared/languages';
import type { Lang } from '../src/shared/types';

function recordingMt() {
  const calls: Array<{ text: string; from: Lang; to: Lang }> = [];
  const engine: MtEngine = {
    loadPair: async () => undefined,
    async translate(text, from, to) {
      calls.push({ text, from, to });
      if (from === to) throw new Error(`degenerate hop: no ${from}->${to} model exists`);
      return `${from}>${to}:${text}`;
    },
  };
  return { engine, calls };
}

describe('pivotPath never inserts a degenerate English hop', () => {
  it('en->vi and vi->en are direct (they ARE the pivot legs)', () => {
    expect(pivotPath('en', 'vi')).toEqual(['en', 'vi']);
    expect(pivotPath('vi', 'en')).toEqual(['vi', 'en']);
  });

  it('en->de is direct', () => {
    expect(pivotPath('en', 'de')).toEqual(['en', 'de']);
  });

  it('de->en is direct', () => {
    expect(pivotPath('de', 'en')).toEqual(['de', 'en']);
  });

  it('de<->vi still pivots via English exactly once', () => {
    expect(pivotPath('de', 'vi')).toEqual(['de', 'en', 'vi']);
    expect(pivotPath('vi', 'de')).toEqual(['vi', 'en', 'de']);
  });
});

describe('app topology: standalone translateWithTimings over a nested PivotTranslator', () => {
  it('de->vi completes with exactly two real passes and no en->en hop', async () => {
    const { engine, calls } = recordingMt();
    const nested = new PivotTranslator(engine); // what getMt() used to return
    const result = await translateWithTimings(nested, 'Guten Morgen', 'de', 'vi');
    expect(result.text).toBe('en>vi:de>en:Guten Morgen');
    expect(calls.map((c) => [c.from, c.to])).toEqual([
      ['de', 'en'],
      ['en', 'vi'],
    ]);
    expect(result.passes.map((p) => [p.from, p.to])).toEqual([
      ['de', 'en'],
      ['en', 'vi'],
    ]);
  });

  it('vi->de completes with exactly two real passes and no en->en hop', async () => {
    const { engine, calls } = recordingMt();
    const nested = new PivotTranslator(engine);
    const result = await translateWithTimings(nested, 'Xin chao', 'vi', 'de');
    expect(result.text).toBe('en>de:vi>en:Xin chao');
    expect(calls.map((c) => [c.from, c.to])).toEqual([
      ['vi', 'en'],
      ['en', 'de'],
    ]);
  });

  it('direct pairs stay single-pass through the same nesting', async () => {
    const { engine, calls } = recordingMt();
    const nested = new PivotTranslator(engine);
    const result = await translateWithTimings(nested, 'Hallo', 'de', 'en');
    expect(result.text).toBe('de>en:Hallo');
    expect(calls).toEqual([{ text: 'Hallo', from: 'de', to: 'en' }]);
  });
});

describe('raw-engine topology (context.getMt now returns the single-pass engine)', () => {
  it('translateWithTimings over the raw engine walks the pivot itself', async () => {
    const { engine, calls } = recordingMt();
    const result = await translateWithTimings(engine, 'Hallo', 'de', 'vi');
    expect(result.text).toBe('en>vi:de>en:Hallo');
    expect(calls.map((c) => [c.from, c.to])).toEqual([
      ['de', 'en'],
      ['en', 'vi'],
    ]);
  });
});
