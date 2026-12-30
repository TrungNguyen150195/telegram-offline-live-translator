/** AC-6 / AC-7: MT orchestration, direct vs English pivot, pass timings. */
import { describe, expect, it } from 'vitest';
import { PivotTranslator, type MtEngine } from '../src/mt/translator';
import type { Lang } from '../src/shared/types';

function recordingMt(): { engine: MtEngine; calls: { text: string; from: Lang; to: Lang }[] } {
  const calls: { text: string; from: Lang; to: Lang }[] = [];
  const engine: MtEngine = {
    async loadPair() {},
    async translate(text, from, to) {
      calls.push({ text, from, to });
      return `${to}:${text}`;
    },
  };
  return { engine, calls };
}

describe('PivotTranslator', () => {
  it('de->en is a single direct pass (AC-6)', async () => {
    const { engine, calls } = recordingMt();
    const t = new PivotTranslator(engine, () => 0);
    expect(await t.translate('hallo welt', 'de', 'en')).toBe('en:hallo welt');
    expect(calls).toEqual([{ text: 'hallo welt', from: 'de', to: 'en' }]);
  });

  it('de->vi pivots via English in one runtime, two passes (AC-7)', async () => {
    const { engine, calls } = recordingMt();
    const t = new PivotTranslator(engine, () => 0);
    const result = await t.translateWithTimings('guten tag', 'de', 'vi');
    expect(result.text).toBe('vi:en:guten tag'); // de->en then en->vi, composed
    expect(calls.map((c) => [c.from, c.to])).toEqual([
      ['de', 'en'],
      ['en', 'vi'],
    ]);
    expect(result.passes).toHaveLength(2);
  });

  it('vi->de also pivots via English (AC-7)', async () => {
    const { engine, calls } = recordingMt();
    const t = new PivotTranslator(engine, () => 0);
    expect(await t.translate('xin chao', 'vi', 'de')).toBe('de:en:xin chao');
    expect(calls.map((c) => [c.from, c.to])).toEqual([
      ['vi', 'en'],
      ['en', 'de'],
    ]);
  });

  it('records per-pass timings for QA (AC-7)', async () => {
    let tick = 0;
    const { engine } = recordingMt();
    const t = new PivotTranslator(engine, () => (tick += 10));
    const result = await t.translateWithTimings('x', 'de', 'vi');
    expect(result.passes.map((p) => p.ms)).toEqual([10, 10]);
  });

  it('en->de is a single direct pass', async () => {
    const { engine, calls } = recordingMt();
    const t = new PivotTranslator(engine, () => 0);
    expect(await t.translate('hello', 'en', 'de')).toBe('de:hello');
    expect(calls).toHaveLength(1);
  });
});
