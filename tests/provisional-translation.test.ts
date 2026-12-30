/**
 * Issue #8 — provisional (streaming) translation + guards.
 * Reducer: provisional slot semantics (fill / preserve / replace, stale drop).
 * Pipeline: throttle, material-change gate, in-flight dedupe + dirty re-run,
 * FINAL supersedes provisional, TTS hook fires for finals only, pivot works,
 * provisional errors stay silent, latency metrics record finals only.
 */

/** @vitest-environment happy-dom */
import { describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { AsrPipeline, isMaterialPartialChange, PROVISIONAL_THROTTLE_MS } from '../src/asr/pipeline';
import { initialSessionState, reduceSession } from '../src/session/sessionStore';
import { CaptionsView } from '../src/app/components';
import { LatencyRecorder } from '../src/shared/latency';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import type { MtEngine } from '../src/mt/translator';
import type { Lang, LangPair } from '../src/shared/types';

/** Scriptable ASR engine (same pattern as pipeline.test.ts). */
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

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Fake MT with a call log and an optional hold gate (in-flight control). */
class FakeMt implements MtEngine {
  calls: Array<{ text: string; from: Lang; to: Lang }> = [];
  gate: { promise: Promise<void>; resolve: () => void } | null = null;

  async loadPair(): Promise<void> {}
  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    this.calls.push({ text, from, to });
    if (this.gate) await this.gate.promise;
    return `${from}>${to}:${text}`;
  }
  hold(): { promise: Promise<void>; resolve: () => void } {
    this.gate = deferred<void>();
    return this.gate;
  }
}

function flushAsync() {
  return new Promise((r) => setTimeout(r, 0));
}

function makePipeline(
  mt: FakeMt,
  opts: { clock?: { t: number }; throttleMs?: number; pair?: LangPair } = {},
) {
  const engines: ScriptedAsrEngine[] = [];
  const latency = new LatencyRecorder(() => 0);
  const clock = opts.clock ?? { t: 1000 };
  const spoken: Array<{ id: string; text: string }> = [];
  const translationErrors: string[] = [];
  const pipeline = new AsrPipeline({
    getAsrEngine: (pair, _generation, cb) => {
      const engine = new ScriptedAsrEngine(pair.split('->')[0] as Lang);
      engine.cb = cb;
      engines.push(engine);
      return engine;
    },
    getMtEngine: async () => mt,
    latency,
    onState: () => undefined,
    initialPair: opts.pair,
    provisionalThrottleMs: opts.throttleMs,
    now: () => clock.t,
    onTranslated: (id, text) => spoken.push({ id, text }),
    onTranslationError: (m) => translationErrors.push(m),
  });
  const caption = (id: string) => pipeline.getState().captions.find((c) => c.id === id);
  return { pipeline, engines, latency, clock, spoken, translationErrors, caption };
}

describe('sessionStore (provisional translation slot, issue #8)', () => {
  it('fills the provisional slot on TRANSLATED(provisional), preserves it across partials, replaces it in place with the final', () => {
    let s = initialSessionState('de->en');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's1', translatedText: 'hello', generation: 0, provisional: true });
    expect(s.captions[0].provisionalTranslation).toBe('hello');
    expect(s.captions[0].translatedText).toBeNull();

    // Subsequent partial upserts PRESERVE the provisional translation.
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo welt', pair: 'de->en', generation: 0 });
    expect(s.captions[0].provisionalTranslation).toBe('hello');
    expect(s.captions[0].translatedText).toBeNull();

    // FINAL keeps it (still provisional until the real translation lands)...
    s = reduceSession(s, { type: 'FINAL', segmentId: 's1', text: 'hallo welt', pair: 'de->en', generation: 0 });
    expect(s.captions[0].provisionalTranslation).toBe('hello');

    // ...and the final translation REPLACES it in the same caption (AC-PT-2).
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's1', translatedText: 'hello world', generation: 0 });
    expect(s.captions[0].translatedText).toBe('hello world');
    expect(s.captions[0].provisionalTranslation).toBeNull();
    expect(s.captions).toHaveLength(1); // no duplicates
  });

  it('drops provisional translations from a stale generation (AC-8)', () => {
    let s = initialSessionState('de->en');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0 });
    // generation bumped by the switch -> provisional must be dropped.
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's1', translatedText: 'hello', generation: 1, provisional: true });
    expect(s.captions[0].provisionalTranslation).toBeNull();
  });

  it('a late provisional never overwrites an already-final translation (belt-and-braces)', () => {
    let s = initialSessionState();
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'FINAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's1', translatedText: 'hello', generation: 0 });
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's1', translatedText: 'STALE PROVISIONAL', generation: 0, provisional: true });
    expect(s.captions[0].translatedText).toBe('hello');
    expect(s.captions[0].provisionalTranslation).toBeNull();
  });

  it('renders the provisional translation with the distinct .provisional class (AC-PT-1)', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(
      h(CaptionsView, {
        captions: [
          {
            id: 's1',
            sourceText: 'hallo welt',
            translatedText: 'hello world',
            isPartial: false,
            pair: 'de->en',
            generation: 0,
          },
          {
            id: 's2',
            sourceText: 'guten',
            translatedText: null,
            provisionalTranslation: 'good',
            isPartial: true,
            pair: 'de->en',
            generation: 0,
          },
        ],
      }),
      container,
    );
    const provisional = container.querySelector('.translation.provisional');
    expect(provisional?.textContent).toBe('good');
    // The FINAL translation carries no provisional marker (visually distinct).
    const translations = container.querySelectorAll('.translation');
    expect(translations).toHaveLength(2);
    expect(translations[0].classList.contains('provisional')).toBe(false);
    expect(translations[1].classList.contains('provisional')).toBe(true);
    container.remove();
  });
});

describe('isMaterialPartialChange (material-change gate)', () => {
  it('empty -> anything is material; whitespace-only is not', () => {
    expect(isMaterialPartialChange(undefined, 'hallo')).toBe(true);
    expect(isMaterialPartialChange('hallo', '   ')).toBe(false);
  });
  it('word-count increase is material; punctuation/short ticks are not', () => {
    expect(isMaterialPartialChange('hallo', 'hallo welt')).toBe(true);
    expect(isMaterialPartialChange('hallo', 'hallo.')).toBe(false);
    expect(isMaterialPartialChange('hallo', 'hallo')).toBe(false);
  });
  it('a meaningful length delta without new words is material', () => {
    expect(isMaterialPartialChange('ein', 'eintrettenwerdende')).toBe(true);
    expect(isMaterialPartialChange('ein', 'eins')).toBe(false);
  });
});

describe('AsrPipeline provisional translation (issue #8)', () => {
  it(`throttles: multiple partials within ${PROVISIONAL_THROTTLE_MS}ms produce at most 1 provisional MT call (AC-PT-1)`, async () => {
    const mt = new FakeMt();
    const { pipeline, engines, clock, caption } = makePipeline(mt, { clock: { t: 1000 } });
    await pipeline.start();
    engines[0].emitPartial('s1', 'guten');
    await flushAsync();
    engines[0].emitPartial('s1', 'guten mor'); // material, but inside the window -> skipped
    await flushAsync();
    engines[0].emitPartial('s1', 'guten morg'); // still inside the window -> skipped
    await flushAsync();
    expect(mt.calls).toHaveLength(1);
    expect(caption('s1')?.provisionalTranslation).toBe('de>en:guten');

    clock.t = 1000 + PROVISIONAL_THROTTLE_MS + 1; // window elapsed
    engines[0].emitPartial('s1', 'guten morgen'); // material (new word)
    await flushAsync();
    expect(mt.calls).toHaveLength(2);
    expect(caption('s1')?.provisionalTranslation).toBe('de>en:guten morgen');
  });

  it('material gate: unchanged / trivially-changed partials burn no MT pass', async () => {
    const mt = new FakeMt();
    const { pipeline, engines, clock, caption } = makePipeline(mt, { clock: { t: 1000 } });
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo');
    await flushAsync();
    expect(mt.calls).toHaveLength(1);

    clock.t += PROVISIONAL_THROTTLE_MS + 1;
    engines[0].emitPartial('s1', 'hallo'); // unchanged
    engines[0].emitPartial('s1', 'hallo,'); // punctuation tick only
    await flushAsync();
    expect(mt.calls).toHaveLength(1);
    expect(caption('s1')?.provisionalTranslation).toBe('de>en:hallo');
  });

  it('in-flight dedupe + dirty re-run: newer partials mark dirty, one re-run after completion', async () => {
    const mt = new FakeMt();
    const { pipeline, engines, caption } = makePipeline(mt);
    await pipeline.start();

    const gate = mt.hold();
    engines[0].emitPartial('s1', 'eins zwei'); // provisional #1, held in flight
    await flushAsync();
    expect(mt.calls).toHaveLength(1);

    engines[0].emitPartial('s1', 'eins zwei drei'); // dirty, no second call yet
    engines[0].emitPartial('s1', 'eins zwei drei vier'); // still the same dirty slot
    expect(mt.calls).toHaveLength(1);

    gate.resolve();
    await flushAsync();
    await flushAsync();
    // Dirty re-run: exactly ONE extra call with the newest text.
    expect(mt.calls).toHaveLength(2);
    expect(mt.calls[1].text).toBe('eins zwei drei vier');
    expect(caption('s1')?.provisionalTranslation).toBe('de>en:eins zwei drei vier');
  });

  it('FINAL supersedes the in-flight provisional: no overwrite, no duplicate (AC-PT-2)', async () => {
    const mt = new FakeMt();
    const { pipeline, engines, caption, spoken } = makePipeline(mt);
    await pipeline.start();

    const gate = mt.hold();
    engines[0].emitPartial('s1', 'guten morgen'); // provisional in flight (held)
    await flushAsync();

    engines[0].emitFinal('s1', 'guten morgen, wie geht es dir'); // final wins
    await flushAsync();
    // The final translation path issued its own call behind the same gate —
    // release it once; both the provisional and the final pass proceed.
    gate.resolve();
    await flushAsync();
    await flushAsync();

    const c = caption('s1')!;
    expect(c.translatedText).toBe('de>en:guten morgen, wie geht es dir');
    expect(c.provisionalTranslation).toBeNull(); // replaced, not duplicated
    expect(c.isPartial).toBe(false);
    // TTS hook fired for the FINAL translation only (AC-PT-5).
    expect(spoken).toEqual([{ id: 's1', text: 'de>en:guten morgen, wie geht es dir' }]);
  });

  it('pivot pair (de->vi): provisional runs the 2-pass pivot (AC-PT-3)', async () => {
    const mt = new FakeMt();
    const { pipeline, engines, caption } = makePipeline(mt, { pair: 'de->vi' });
    await pipeline.start();
    engines[0].emitPartial('s1', 'guten morgen');
    await flushAsync();
    expect(mt.calls.map((c) => [c.from, c.to])).toEqual([
      ['de', 'en'],
      ['en', 'vi'],
    ]);
    expect(caption('s1')?.provisionalTranslation).toBe('en>vi:de>en:guten morgen');
  });

  it('provisional failures are silent (no error banner); the final path still reports (AC issue #8)', async () => {
    const mt = new FakeMt();
    vi.spyOn(mt, 'translate').mockRejectedValue(new Error('model exploded'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pipeline, engines, caption, translationErrors } = makePipeline(mt);
    await pipeline.start();

    engines[0].emitPartial('s1', 'guten morgen');
    await flushAsync();
    expect(translationErrors).toEqual([]); // provisional: silent, no banner
    expect(caption('s1')?.provisionalTranslation).toBeNull(); // no provisional text shown

    engines[0].emitFinal('s1', 'guten morgen');
    await flushAsync();
    expect(translationErrors).toHaveLength(1); // final: visible error as today
    errorSpy.mockRestore();
  });

  it('latency metrics record FINAL translations only — provisional never pollutes (AC-PT-7)', async () => {
    const mt = new FakeMt();
    const { pipeline, engines, latency } = makePipeline(mt);
    const finalSpy = vi.spyOn(latency, 'markSegmentFinalized');
    const renderSpy = vi.spyOn(latency, 'markTranslationRendered');
    await pipeline.start();

    engines[0].emitPartial('s1', 'guten morgen'); // provisional only
    await flushAsync();
    expect(finalSpy).not.toHaveBeenCalled();
    expect(renderSpy).not.toHaveBeenCalled();

    engines[0].emitFinal('s1', 'guten morgen');
    await flushAsync();
    expect(finalSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy).toHaveBeenCalledTimes(1);
  });

  it('no provisional work after pause or stop (AC-PT-4)', async () => {
    const mt = new FakeMt();
    const { pipeline, engines, clock } = makePipeline(mt, { clock: { t: 1000 } });
    await pipeline.start();
    engines[0].emitPartial('s1', 'guten');
    await flushAsync();
    expect(mt.calls).toHaveLength(1);

    pipeline.pause();
    clock.t += PROVISIONAL_THROTTLE_MS + 1;
    engines[0].emitPartial('s1', 'guten morgen alle');
    await flushAsync();
    expect(mt.calls).toHaveLength(1); // paused -> no provisional MT

    await pipeline.resume();
    await pipeline.stop();
    engines[0].emitPartial('s1', 'guten morgen alle miteinander');
    await flushAsync();
    expect(mt.calls).toHaveLength(1); // stopped -> no provisional MT
  });

  it('pair switch drops in-flight provisional work (AC-PT-4 / AC-8)', async () => {
    const mt = new FakeMt();
    const { pipeline, engines, caption } = makePipeline(mt);
    await pipeline.start();

    const gate = mt.hold();
    engines[0].emitPartial('s1', 'guten morgen'); // provisional in flight
    await flushAsync();

    await pipeline.switchPair('de->vi'); // generation bump; provisional state reset
    gate.resolve();
    await flushAsync();
    await flushAsync();

    // Captions were cleared and no stale provisional text can appear.
    expect(pipeline.getState().captions).toEqual([]);
    expect(caption('s1')).toBeUndefined();
    // The dropped result never re-runs on the new pair: still only 1 call.
    expect(mt.calls).toHaveLength(1);
  });
});
