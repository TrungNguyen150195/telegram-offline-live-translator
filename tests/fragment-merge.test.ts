/**
 * Issue #53 — fragment-merge policy (AC-FRAG-1..11), headless.
 *
 * Pure predicate tests + pipeline state-machine tests driven through the
 * SAME fake-engine seams as the AC-CX suites (ScriptedAsrEngine + ScriptedMt);
 * the silence timer runs under vi's fake timers (single reset-on-event timer).
 * The CI env pins the kill-switch default OFF (vitest.config.ts) so these
 * tests enable the policy explicitly via the pipeline's `fragmentPolicy`
 * dep; the kill-switch matrix is tested against the flag module directly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import type { MtEngine } from '../src/mt/translator';
import type { Caption, Lang, LangPair } from '../src/shared/types';
import { LatencyRecorder } from '../src/shared/latency';
import {
  FRAGMENT_MAX_WORDS,
  FRAGMENT_MAX_DURATION_MS,
  FRAGMENT_BUFFER_MAX_COUNT,
  FRAGMENT_BUFFER_MAX_CHARS,
  FRAGMENT_FLUSH_SILENCE_MS,
  isFragmentSegment,
  fragmentWordCount,
  segmentDurationMs,
} from '../src/asr/fragmentPolicy';
import {
  FRAGMENT_MERGE_FLAG_KEY,
  FRAGMENT_MERGE_ENABLED_DEFAULT,
  isFragmentMergeEnabled,
  setFragmentMergeEnabled,
  type FlagStorage,
} from '../src/asr/fragmentFlag';

// ---------------------------------------------------------------------------
// Fakes (same pattern as context-aware-translation.test.ts)
// ---------------------------------------------------------------------------
class ScriptedAsrEngine implements AsrEngine {
  cb!: AsrCallbacks;
  resetCount = 0;
  constructor(public readonly language: Lang) {}
  feed(_samples: Float32Array, _timestampMs: number): void {}
  async reset(): Promise<void> {
    this.resetCount += 1;
  }
  dispose(): void {}
  /** duration-controlled FINAL: (startMs, endMs) forwarded as reported. */
  emitFinal(id: string, text: string, startMs: number | null = 0, endMs: number | null = 10): void {
    this.cb.onFinal(id, text, startMs, endMs);
  }
  emitPartial(id: string, text: string): void {
    this.cb.onPartial(id, text, 0);
  }
}

class ScriptedMt implements MtEngine {
  calls: Array<{ text: string; from: Lang; to: Lang }> = [];
  behavior: 'ok' | 'fail' = 'ok';
  async loadPair(): Promise<void> {}
  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    this.calls.push({ text, from, to });
    if (this.behavior === 'fail') throw new Error('model exploded');
    return text
      .split('\n')
      .map((line) => `${from}>${to}:${line}`)
      .join('\n');
  }
}

function makePipeline(
  mt: ScriptedMt,
  opts: {
    pair?: LangPair;
    fragmentPolicy?: boolean;
    fragmentFlushSilenceMs?: number;
    mtTimeoutMs?: number;
  } = {},
) {
  const engines: ScriptedAsrEngine[] = [];
  const latency = new LatencyRecorder(() => 0);
  const spoken: Array<{ id: string; text: string; pair?: LangPair; sourceText?: string }> = [];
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
    initialPair: opts.pair ?? 'de->vi',
    mtTimeoutMs: opts.mtTimeoutMs,
    fragmentPolicy: opts.fragmentPolicy,
    fragmentFlushSilenceMs: opts.fragmentFlushSilenceMs,
    onTranslated: (id, text, pair, sourceText) => spoken.push({ id, text, pair, sourceText }),
    onTranslationError: (m) => translationErrors.push(m),
  });
  const caption = (id: string): Caption | undefined =>
    pipeline.getState().captions.find((c) => c.id === id);
  return { pipeline, engines, spoken, translationErrors, caption, mt };
}

// Fake-timer-aware microtask flush (real setTimeout never fires under vi).
const flushAsync = () => vi.advanceTimersByTimeAsync(0);

// The #49 recorded fragment evidence (the exact texts from the device taxonomy).
const FRAG_1 = 'Und.';
const FRAG_2 = 'Mut weiner';
const FRAG_3 = 'Noch ein paar.';
const FRAG_4 = 'Und da hatte ich.';
const SENTENCE = 'Ich habe gestern mit Anna gesprochen.';

/**
 * The generic PivotTranslator walks de->vi as TWO legs (de->en->vi); the
 * ScriptedMt prefixes each line per leg. A single-line unit T therefore
 * yields: leg1 input T, leg2 input `de>en:${T}`, translated
 * `en>vi:de>en:${T}`. Assert on `pivoted(...)` — ONE translateWithTimings
 * call per unit, TWO MtEngine.translate legs (AC-CX-4).
 */
const pivoted = (t: string) => `en>vi:de>en:${t}`;
const leg2Input = (t: string) => `de>en:${t}`;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// AC-FRAG-1 — the detection predicate
// ---------------------------------------------------------------------------
describe('isFragmentSegment (AC-FRAG-1)', () => {
  it('word boundary: 4 words fragment, 5 words not', () => {
    expect(isFragmentSegment('eins zwei drei vier')).toBe(true);
    expect(isFragmentSegment('eins zwei drei vier fünf')).toBe(false);
    expect(fragmentWordCount('eins zwei drei vier')).toBe(FRAGMENT_MAX_WORDS);
  });

  it('duration boundary: unknown -> fragment; 1999 ms -> fragment; 2000 ms -> not', () => {
    expect(isFragmentSegment('eins zwei', undefined)).toBe(true);
    expect(isFragmentSegment('eins zwei', FRAGMENT_MAX_DURATION_MS - 1)).toBe(true);
    expect(isFragmentSegment('eins zwei', FRAGMENT_MAX_DURATION_MS)).toBe(false);
    expect(isFragmentSegment('eins zwei', 50_000)).toBe(false);
  });

  it('the #49 evidence fragments classify exactly as documented', () => {
    for (const f of [FRAG_1, FRAG_2, FRAG_3, FRAG_4]) expect(isFragmentSegment(f)).toBe(true);
    // the documented residual class: the 6-word mid-thought fragment is OUT of scope
    expect(isFragmentSegment('Eine bestimmte Erfahrung, wo ein.')).toBe(false);
    // a full sentence with timestamps is never a fragment
    expect(isFragmentSegment(SENTENCE, 4300)).toBe(false);
  });

  it('segmentDurationMs: only BOTH ordered bounds count (no mixed-clock fallback)', () => {
    expect(segmentDurationMs(100, 2100)).toBe(2000);
    expect(segmentDurationMs(null, 2100)).toBeUndefined();
    expect(segmentDurationMs(100, null)).toBeUndefined();
    expect(segmentDurationMs(2100, 100)).toBeUndefined(); // unordered clocks
  });

  it('threshold constants are the exported, evidence-backed values', () => {
    expect(FRAGMENT_MAX_WORDS).toBe(4);
    expect(FRAGMENT_MAX_DURATION_MS).toBe(2000);
    expect(FRAGMENT_BUFFER_MAX_COUNT).toBe(3);
    expect(FRAGMENT_BUFFER_MAX_CHARS).toBe(120);
    expect(FRAGMENT_FLUSH_SILENCE_MS).toBe(10_000);
  });

  it('multi-line / padded fragment text normalizes via toSentenceLine', () => {
    expect(isFragmentSegment('Und.\n')).toBe(true);
    expect(isFragmentSegment('  Noch   ein  paar.  ')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Kill-switch flag (house llmFlag pattern)
// ---------------------------------------------------------------------------
describe('fragment merge kill-switch flag', () => {
  it('CI pins the build default OFF (VITE_ASR_FRAGMENT_MERGE=off in vitest env)', () => {
    expect(FRAGMENT_MERGE_ENABLED_DEFAULT).toBe(false);
    expect(isFragmentMergeEnabled()).toBe(false);
  });

  it('storage override matrix: stored on/off wins; other values fall to the default', () => {
    const store = (v: string | null): FlagStorage => ({
      getItem: () => v,
      setItem: () => undefined,
    });
    expect(isFragmentMergeEnabled(store('on'))).toBe(true); // stored 'on' beats the CI-pinned env
    expect(store(FRAGMENT_MERGE_FLAG_KEY).getItem(FRAGMENT_MERGE_FLAG_KEY)).toBe(FRAGMENT_MERGE_FLAG_KEY);
    expect(isFragmentMergeEnabled(store('off'))).toBe(false);
    expect(isFragmentMergeEnabled(store('garbage'))).toBe(false); // build default (off in CI)
    expect(isFragmentMergeEnabled(store(null))).toBe(false);
    expect(isFragmentMergeEnabled(null)).toBe(false); // no storage (node env)
  });

  it('setFragmentMergeEnabled round-trips; a throwing storage never breaks the caller', () => {
    const backing = new Map<string, string>();
    const store: FlagStorage = {
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => backing.set(k, v),
    };
    setFragmentMergeEnabled(true, store);
    expect(isFragmentMergeEnabled(store)).toBe(true);
    setFragmentMergeEnabled(false, store);
    expect(isFragmentMergeEnabled(store)).toBe(false);
    const throwing: FlagStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(() => isFragmentMergeEnabled(throwing)).not.toThrow();
    expect(() => setFragmentMergeEnabled(true, throwing)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// AC-FRAG-2 — buffering: no solo MT / context / onTranslated / TTS
// ---------------------------------------------------------------------------
describe('fragment buffering (AC-FRAG-2)', () => {
  it('a sub-threshold FINAL is buffered, never translated solo', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken, caption } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_3);
    await flushAsync();

    // FINAL dispatched: source-only caption, translatedText null (pending render state)
    expect(caption('s1')?.sourceText).toBe(FRAG_3);
    expect(caption('s1')?.translatedText).toBeNull();
    expect(mt.calls).toHaveLength(0); // NO MT pass
    expect(pipeline.contextSentences()).toEqual([]); // NO context push
    expect(spoken).toHaveLength(0); // NO onTranslated => nothing persisted, nothing spoken
    expect(pipeline.fragmentBufferSize()).toBe(1);
  });

  it('an empty FINAL is never buffered (existing empty gate short-circuits first)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', '   \n  ');
    await flushAsync();
    expect(pipeline.fragmentBufferSize()).toBe(0);
    expect(mt.calls).toHaveLength(0);
  });

  it('a fragment\u0027s provisional bookkeeping dies at its FINAL (AC-PT-2 parity)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].feed(new Float32Array(16), 0); // partial -> provisional machinery runs
    engines[0].emitFinal('s1', FRAG_2);
    await flushAsync();
    expect(pipeline.bookkeepingSizes().provisional).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// AC-FRAG-3 — merge-on-next-final (ONE mt call, next id, exactly-once)
// ---------------------------------------------------------------------------
describe('merge on next final (AC-FRAG-3)', () => {
  it('fragment + next final translate ONCE as a merged unit under the NEXT id', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken, caption } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_4);
    await flushAsync();
    engines[0].emitFinal('s2', SENTENCE);
    await flushAsync();

    const merged = `${FRAG_4} ${SENTENCE}`;
    // ONE translateWithTimings call = TWO pivot legs; the leg-1 input carries
    // the merged sentence (context was empty here — no context line)
    expect(mt.calls).toHaveLength(2);
    expect(mt.calls[0].text).toBe(merged);
    expect(mt.calls[1].text).toBe(leg2Input(merged));
    // merged translation dispatches under the NEXT segment's id
    expect(caption('s2')?.translatedText).toBe(pivoted(merged));
    // onTranslated EXACTLY ONCE with the merged source text
    expect(spoken).toEqual([
      { id: 's2', text: pivoted(merged), pair: 'de->vi', sourceText: merged },
    ]);
    // the merged sentence enters the context buffer exactly once (the fragment never separately)
    expect(pipeline.contextSentences()).toEqual([`${FRAG_4} ${SENTENCE}`]);
    // the fragment caption REMAINS source-only (OQ-1 KEEP CAPTION, AC-FRAG-8)
    expect(caption('s1')?.translatedText).toBeNull();
    expect(caption('s1')?.sourceText).toBe(FRAG_4);
  });

  it('a merged unit is the ONLY context entry even when the fragment was the FIRST segment', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_1); // first segment of the session: empty context
    await flushAsync();
    engines[0].emitFinal('s2', SENTENCE);
    await flushAsync();
    // no context line for the merged unit (context was empty at its dispatch)
    const merged = `${FRAG_1} ${SENTENCE}`;
    expect(mt.calls[0].text).toBe(merged);
    expect(pipeline.contextSentences()).toEqual([merged]);
  });

  it('MT failure of a MERGED translation: banner via the existing taxonomy; merged sentence stays in context (AC-CX-11)', async () => {
    const mt = new ScriptedMt();
    mt.behavior = 'fail';
    const { pipeline, engines, spoken, translationErrors } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_2);
    await flushAsync();
    engines[0].emitFinal('s2', SENTENCE);
    await flushAsync();
    expect(spoken).toHaveLength(0);
    expect(translationErrors).toEqual(['model exploded']);
    expect(pipeline.contextSentences()).toEqual([`${FRAG_2} ${SENTENCE}`]); // AC-CX-11
  });
});

// ---------------------------------------------------------------------------
// AC-FRAG-4 — consecutive fragments chain + buffer cap
// ---------------------------------------------------------------------------
describe('consecutive fragment chains (AC-FRAG-4)', () => {
  it('fragments accumulate and translate as ONE merged unit on the next final', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('s2', FRAG_2);
    await flushAsync();
    engines[0].emitFinal('s3', SENTENCE);
    await flushAsync();
    const merged = `${FRAG_1} ${FRAG_2} ${SENTENCE}`;
    expect(mt.calls).toHaveLength(2); // ONE pass = two pivot legs
    expect(mt.calls[0].text).toBe(merged);
    expect(mt.calls[1].text).toBe(leg2Input(merged));
    expect(spoken).toHaveLength(1);
    expect(spoken[0].text).toBe(pivoted(merged));
    expect(spoken[0].sourceText).toBe(merged);
    expect(pipeline.contextSentences()).toEqual([`${FRAG_1} ${FRAG_2} ${SENTENCE}`]);
  });

  it('exceeding the buffer cap flushes the chain best-effort AS-IS; buffering restarts empty', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    for (const [i, frag] of [FRAG_1, FRAG_2, FRAG_3, FRAG_4].entries()) {
      engines[0].emitFinal(`f${i + 1}`, frag);
      await flushAsync();
    }
    // 3 buffered; the 4th push overflows the COUNT cap -> flush(F1..F3 as-is)
    // the 4th push makes the buffer hold 4 (> cap 3) -> the ACCUMULATED chain
    // (all four) flushes best-effort as ONE unit (AC-FRAG-4)
    const flushedChain = `${FRAG_1} ${FRAG_2} ${FRAG_3} ${FRAG_4}`;
    expect(mt.calls).toHaveLength(2); // one unit = two pivot legs
    expect(mt.calls[0].text).toBe(flushedChain); // translated AS-IS (no context yet)
    expect(spoken).toEqual([
      { id: 'f1', text: pivoted(flushedChain), pair: 'de->vi', sourceText: flushedChain },
    ]);
    expect(pipeline.fragmentBufferSize()).toBe(0); // buffering restarted EMPTY
    // the next non-fragment final translates solo (nothing left to merge)
    engines[0].emitFinal('s9', SENTENCE);
    await flushAsync();
    expect(mt.calls).toHaveLength(4);
    // the FLUSHED chain entered the context buffer (AC-CX-11 semantics for the
    // flushed unit) -> s9's MT input carries it as the context line; the strip
    // picks the SENTENCE line
    expect(mt.calls[2].text).toBe(`${flushedChain}\n${SENTENCE}`);
    expect(mt.calls[3].text).toBe(`de>en:${flushedChain}\nde>en:${SENTENCE}`); // leg2 input = leg1 output
    expect(spoken).toHaveLength(2);
    expect(spoken[1].text).toBe(pivoted(SENTENCE)); // the stripped SENTENCE line
    expect(spoken[1].sourceText).toBe(SENTENCE);
  });

  it('the CHARS cap (120) flushes too (4-word fragments ~43 chars each)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    // 4 words each (still a fragment) but ~43 chars: three of them = 131 > 120
    const frag = (c: string) => `${c.repeat(10)} ${c.repeat(10)} ${c.repeat(10)} ${c.repeat(10)}`;
    for (const [i, c] of ['a', 'b', 'c'].entries()) {
      engines[0].emitFinal(`f${i + 1}`, frag(c));
      await flushAsync();
    }
    // the 3rd push overflows the CHARS cap -> all three flush as ONE as-is unit
    const chain = `${frag('a')} ${frag('b')} ${frag('c')}`;
    expect(mt.calls).toHaveLength(2); // one unit = two pivot legs
    expect(mt.calls[0].text).toBe(chain);
    expect(spoken).toHaveLength(1);
    expect(spoken[0].sourceText).toBe(chain);
    expect(pipeline.fragmentBufferSize()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// AC-FRAG-5 — silence flush (single reset-on-event timer, injectable bound)
// ---------------------------------------------------------------------------
describe('silence flush (AC-FRAG-5)', () => {
  it('a buffered fragment flushes as-is after the silence bound', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_3);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(FRAGMENT_FLUSH_SILENCE_MS);
    expect(mt.calls).toHaveLength(2); // one unit = two pivot legs
    expect(mt.calls[0].text).toBe(FRAG_3); // translated AS-IS
    expect(spoken).toEqual([
      { id: 's1', text: pivoted(FRAG_3), pair: 'de->vi', sourceText: FRAG_3 },
    ]);
    expect(pipeline.fragmentBufferSize()).toBe(0);
  });

  it('the timer is SINGLE and reset-on-event: a newer fragment re-arms it (no accumulation)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_1);
    await flushAsync();
    await vi.advanceTimersByTime(FRAGMENT_FLUSH_SILENCE_MS - 1); // just before the bound
    expect(mt.calls).toHaveLength(0);
    engines[0].emitFinal('s2', FRAG_2); // re-arms the SINGLE timer
    await vi.advanceTimersByTime(FRAGMENT_FLUSH_SILENCE_MS - 1); // 9 s since s2: still quiet
    expect(mt.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); // bound reached -> ONE flush of the whole chain
    const merged = `${FRAG_1} ${FRAG_2}`;
    expect(mt.calls).toHaveLength(2); // one unit = two pivot legs
    expect(mt.calls[0].text).toBe(merged);
    expect(mt.calls[1].text).toBe(leg2Input(merged));
    expect(spoken).toHaveLength(1);
    expect(spoken[0].text).toBe(pivoted(merged));
    expect(spoken[0].sourceText).toBe(merged);
  });

  it('the silence bound is injectable', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { fragmentPolicy: true, fragmentFlushSilenceMs: 5 });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_1);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(5);
    expect(mt.calls).toHaveLength(2); // one unit = two pivot legs
  });

  it('a merged final cancels the pending silence timer (nothing to flush)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('s2', SENTENCE); // merge consumes the buffer
    await flushAsync();
    await vi.advanceTimersByTime(FRAGMENT_FLUSH_SILENCE_MS * 2);
    expect(mt.calls).toHaveLength(2); // only the merged unit — no spurious flush
  });
});

// ---------------------------------------------------------------------------
// AC-FRAG-5/6 — pause retains, switch discards, stop flushes, dispose drops
// ---------------------------------------------------------------------------
describe('lifecycle flush rules (AC-FRAG-6)', () => {
  it('pause suspends the timer and RETAINS the buffer; resume restarts it', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_1);
    await flushAsync();
    pipeline.pause();
    await vi.advanceTimersByTime(FRAGMENT_FLUSH_SILENCE_MS * 3); // paused: timer suspended
    expect(mt.calls).toHaveLength(0);
    expect(pipeline.fragmentBufferSize()).toBe(1); // retained (AC-CX-10 parity)
    pipeline.resume();
    await vi.advanceTimersByTimeAsync(FRAGMENT_FLUSH_SILENCE_MS);
    expect(mt.calls).toHaveLength(2); // restarted after resume (one unit = two legs)
    expect(mt.calls[0].text).toBe(FRAG_1);
    expect(pipeline.fragmentBufferSize()).toBe(0);
  });

  it('switchPair DISCARDS the buffer — no old-pair translation can land (AC-8 by construction)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_2);
    await flushAsync();
    expect(pipeline.fragmentBufferSize()).toBe(1);
    await pipeline.switchPair('de->en');
    expect(pipeline.fragmentBufferSize()).toBe(0);
    await vi.advanceTimersByTime(FRAGMENT_FLUSH_SILENCE_MS * 2);
    expect(mt.calls).toHaveLength(0);
    expect(spoken).toHaveLength(0);
  });

  it('stop flushes ONE best-effort unit BEFORE the stop flag flips (result lands)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('s2', FRAG_2);
    await flushAsync();
    await pipeline.stop();
    const merged = `${FRAG_1} ${FRAG_2}`;
    expect(mt.calls).toHaveLength(2); // flushed through the normal path (two legs)
    expect(mt.calls[0].text).toBe(merged);
    expect(spoken).toEqual([
      { id: 's1', text: pivoted(merged), pair: 'de->vi', sourceText: merged },
    ]);
    expect(pipeline.fragmentBufferSize()).toBe(0);
  });

  it('dispose DROPS the buffer — no MT call at all', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_1);
    await flushAsync();
    pipeline.dispose();
    expect(pipeline.fragmentBufferSize()).toBe(0);
    await vi.advanceTimersByTime(FRAGMENT_FLUSH_SILENCE_MS * 2);
    expect(mt.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// AC-FRAG-9/10/11 — threshold fit, invariants, kill-switch
// ---------------------------------------------------------------------------
describe('kill-switch + policy gates (AC-FRAG-10/11)', () => {
  it('policy OFF (fragmentPolicy: false): a sub-threshold final is translated SOLO — byte-identical legacy behavior', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: false });
    await pipeline.start();
    engines[0].emitFinal('s1', FRAG_3);
    await flushAsync();
    expect(mt.calls).toHaveLength(2); // solo translation, as today (two pivot legs)
    expect(mt.calls[0].text).toBe(FRAG_3);
    expect(spoken).toEqual([{ id: 's1', text: pivoted(FRAG_3), pair: 'de->vi', sourceText: FRAG_3 }]);
    expect(pipeline.contextSentences()).toEqual([FRAG_3]);
    expect(pipeline.fragmentBufferSize()).toBe(0);
  });

  it('a fragment-worded segment WITH a long duration is never buffered (duration gate)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    // 3 words but 2.4 s of speech: NOT a fragment
    engines[0].emitFinal('s1', 'Langsam aber kurz', 0, 2400);
    await flushAsync();
    expect(mt.calls).toHaveLength(2); // translated solo (two pivot legs)
    expect(spoken).toHaveLength(1);
    expect(spoken[0].sourceText).toBe('Langsam aber kurz');
    expect(pipeline.fragmentBufferSize()).toBe(0);
  });

  it('partial captions of fragments are UNCHANGED (throttle + material gate untouched)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, caption } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitPartial('seg-1', 'hal');
    await flushAsync();
    expect(caption('seg-1')?.provisionalTranslation).toBe(pivoted('hal')); // provisional pass intact (two legs)
    engines[0].emitFinal('seg-1', FRAG_1);
    await flushAsync();
    // the FINAL supersedes: source-only caption (fragment policy), provisional dead
    expect(caption('seg-1')?.sourceText).toBe(FRAG_1);
    expect(caption('seg-1')?.translatedText).toBeNull();
  });

  it('a fragment whose merged unit exceeds the context char budget: whole-sentence eviction + head-truncated merge context', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { fragmentPolicy: true });
    await pipeline.start();
    // a 599-char sentence enters the context (alone it already exceeds the 512 budget)
    const longSentence = 'wort '.repeat(120).trim();
    engines[0].emitFinal('s0', longSentence);
    await flushAsync();
    expect(pipeline.contextSentences()).toEqual([longSentence]);
    // 4-word fragments of ~115 chars each (the word gate must win over the length)
    const frag = (c: string) => `${c.repeat(28)} ${c.repeat(28)} ${c.repeat(28)} ${c.repeat(28)}`;
    const f1 = frag('x');
    const f2 = frag('y');
    engines[0].emitFinal('f1', f1);
    await flushAsync();
    engines[0].emitFinal('f2', f2);
    await flushAsync();
    // the merged unit (231 chars) entered the buffer as ONE entry
    expect(pipeline.contextSentences()).toEqual([longSentence, `${f1} ${f2}`]);
    // the MERGE's context (calls[2] = merge leg 1; calls[0/1] were s0's own solo
    // unit): the over-budget long sentence is head-truncated at a word boundary
    // (existing selectContextWithinBudget semantics) — never split mid-word
    expect(mt.calls[2].text).toContain(`${f1} ${f2}`);
    expect(mt.calls[2].text.split('\n')[0].split(' ').every((w) => w === 'wort')).toBe(true);
    engines[0].emitFinal('s9', SENTENCE);
    await flushAsync();
    // the next selection keeps ONLY the merged unit (the long sentence evicted WHOLE)
    expect(pipeline.contextSentences()).toEqual([`${f1} ${f2}`, SENTENCE]);
  });
});
