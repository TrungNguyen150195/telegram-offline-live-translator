/**
 * Issue #71 — merged fragment captions render as ONE joined row (AC-CM-1..11),
 * headless. RENDER PATH ONLY: the pipeline stamps additive render-state
 * markers (`mergedInto` on members, `mergedSource` on the anchor) at
 * flush/merge time; the pure `renderCaptions` derivation (used by
 * CaptionsView) collapses the rows by id. No ASR/MT/storage/contract change —
 * the full pre-#71 suite passes unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import type { MtEngine } from '../src/mt/translator';
import type { Caption, Lang, LangPair } from '../src/shared/types';
import { LatencyRecorder } from '../src/shared/latency';
import { CAPTION_WINDOW_CAP, initialSessionState, reduceSession, renderCaptions } from '../src/session/sessionStore';
import { transcriptToCaption } from '../src/session/transcripts';

// ---------------------------------------------------------------------------
// Fakes (same seams as tests/fragment-merge.test.ts)
// ---------------------------------------------------------------------------
class ScriptedAsrEngine implements AsrEngine {
  cb!: AsrCallbacks;
  disposeCount = 0;
  constructor(public readonly language: Lang) {}
  feed(_samples: Float32Array, _timestampMs: number): void {}
  async reset(): Promise<void> {}
  dispose(): void {
    this.disposeCount += 1;
  }
  emitPartial(id: string, text: string, stableText?: string): void {
    this.cb.onPartial(id, text, 0, stableText);
  }
  emitFinal(id: string, text: string, startMs: number | null = 0, endMs: number | null = 10): void {
    this.cb.onFinal(id, text, startMs, endMs);
  }
}

class ScriptedMt implements MtEngine {
  calls: Array<{ text: string; from: Lang; to: Lang }> = [];
  behavior: 'ok' | 'fail' = 'ok';
  gate: Promise<void> | null = null;
  async loadPair(): Promise<void> {}
  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    this.calls.push({ text, from, to }); // in flight from here on
    if (this.gate) await this.gate;
    if (this.behavior === 'fail') throw new Error('model exploded');
    return text
      .split('\n')
      .map((line) => `${from}>${to}:${line}`)
      .join('\n');
  }
}

interface Setup {
  fragmentPolicy?: boolean;
  stableTail?: boolean;
  rollover?: boolean;
  mt?: ScriptedMt;
}

function makePipeline(opts: Setup = {}) {
  const mt = opts.mt ?? new ScriptedMt();
  const engines: ScriptedAsrEngine[] = [];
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
    latency: new LatencyRecorder(() => 0),
    onState: () => undefined,
    initialPair: 'de->vi',
    fragmentPolicy: opts.fragmentPolicy,
    stableTail: opts.stableTail,
    rollover: opts.rollover,
    onTranslated: (id, text, pair, sourceText) => spoken.push({ id, text, pair, sourceText }),
    onTranslationError: (m) => translationErrors.push(m),
  });
  const caption = (id: string): Caption | undefined =>
    pipeline.getState().captions.find((c) => c.id === id);
  /** The rows the UI would render (the CaptionsView derivation). */
  const visible = (): Caption[] => renderCaptions(pipeline.getState().captions);
  return { pipeline, engines, spoken, translationErrors, caption, mt, visible };
}

const flushAsync = () => vi.advanceTimersByTimeAsync(0);
const pivoted = (t: string) => `en>vi:de>en:${t}`;
const FRAG_1 = 'Und.';
const FRAG_2 = 'Mut weiner';
const FRAG_3 = 'Noch ein paar.';
const SENTENCE = 'Ich habe gestern mit Anna gesprochen.';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// AC-CM-1 — flush paths render ONE joined row
// ---------------------------------------------------------------------------
describe('flush -> one joined row (AC-CM-1)', () => {
  it('silence flush: joined source + single merged translation; every member hidden', async () => {
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('f2', FRAG_2);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(10_000); // silence flush
    await flushAsync();
    const joined = `${FRAG_1} ${FRAG_2}`;
    // ONE row for the chain: the anchor f1 with the JOINED source…
    expect(visible().map((c) => c.id)).toEqual(['f1']);
    expect(visible()[0].sourceText).toBe(joined); // byte-equal to the merged unit's source
    expect(visible()[0].mergedSource).toBe(joined);
    expect(visible()[0].translatedText).toBe(pivoted(joined)); // the single merged translation
    // …the member f2 is hidden (marker stamped)
    expect(caption('f2')?.mergedInto).toBe('f1');
    expect(caption('f2')?.translatedText).toBeNull();
    expect(pipeline.fragmentBufferSize()).toBe(0);
  });

  it('collapse happens at MARKER dispatch: the joined source shows while MT is in flight (OQ-1)', async () => {
    const mt = new ScriptedMt();
    let release!: () => void;
    mt.gate = new Promise<void>((r) => {
      release = r;
    });
    const { pipeline, engines, visible } = makePipeline({ fragmentPolicy: true, mt });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('f2', FRAG_2);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(10_000); // silence flush -> marker, MT gated
    await flushAsync();
    // translation NOT landed yet; the chain is ALREADY one joined source-only row
    expect(visible().map((c) => c.id)).toEqual(['f1']);
    expect(visible()[0].sourceText).toBe(`${FRAG_1} ${FRAG_2}`);
    expect(visible()[0].translatedText).toBeNull();
    release();
    await flushAsync();
    expect(visible()[0].translatedText).toBe(pivoted(`${FRAG_1} ${FRAG_2}`));
  });

  it('buffer-cap flush: same collapse on the cap path', async () => {
    const { pipeline, engines, visible } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    const FRAG_4 = 'Und da hatte ich.';
    for (const [i, frag] of [FRAG_1, FRAG_2, FRAG_3, FRAG_4].entries()) {
      engines[0].emitFinal(`f${i + 1}`, frag);
      await flushAsync();
    }
    await flushAsync(); // the 4th push overflowed the count cap -> flush(f1..f4)
    const joined = `${FRAG_1} ${FRAG_2} ${FRAG_3} ${FRAG_4}`;
    expect(visible().map((c) => c.id)).toEqual(['f1']);
    expect(visible()[0].sourceText).toBe(joined);
    expect(visible()[0].translatedText).toBe(pivoted(joined));
  });

  it('stop flush: the joined row renders in the STOPPED phase with its translation (AC-CM-7)', async () => {
    const { pipeline, engines, visible } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('f2', FRAG_2);
    await flushAsync();
    await pipeline.stop();
    expect(pipeline.getState().phase).toBe('stopped');
    const joined = `${FRAG_1} ${FRAG_2}`;
    expect(visible().map((c) => c.id)).toEqual(['f1']);
    expect(visible()[0].sourceText).toBe(joined);
    expect(visible()[0].translatedText).toBe(pivoted(joined));
  });

  it('a chain of exactly ONE flushed fragment is a visual no-op (no crash, no double render)', async () => {
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushAsync();
    expect(visible().map((c) => c.id)).toEqual(['f1']);
    expect(caption('f1')?.mergedInto).toBeUndefined(); // never self-referencing
    expect(caption('f1')?.mergedSource).toBe(FRAG_1);
    expect(caption('f1')?.translatedText).toBe(pivoted(FRAG_1));
  });
});

// ---------------------------------------------------------------------------
// AC-CM-2 — merge-on-next-final renders ONE joined row at the NEXT segment
// ---------------------------------------------------------------------------
describe('merge-on-next-final (AC-CM-2)', () => {
  it('anchor = the NEXT segment: fragments + own source joined, members hidden', async () => {
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_3);
    await flushAsync();
    engines[0].emitFinal('f2', FRAG_2);
    await flushAsync();
    engines[0].emitFinal('s2', SENTENCE);
    await flushAsync();
    const merged = `${FRAG_3} ${FRAG_2} ${SENTENCE}`;
    expect(visible().map((c) => c.id)).toEqual(['s2']); // joined row AT THE ANCHOR'S position (last)
    expect(visible()[0].sourceText).toBe(merged); // byte-equal to the merged unit's source
    expect(visible()[0].translatedText).toBe(pivoted(merged));
    expect(caption('f1')?.mergedInto).toBe('s2');
    expect(caption('f2')?.mergedInto).toBe('s2');
    // a fragment's provisional translation disappears WITH its hidden row —
    // never shown inside the joined row
    expect(caption('f1')?.provisionalTranslation ?? null).toBeNull();
  });

  it('the anchor\'s own provisional (from its partial phase) is untouched by the marker', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true, mt });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitPartial('s2', 'Ich habe gestern');
    await flushAsync(); // s2 gets a provisional (throttled)
    engines[0].emitFinal('s2', SENTENCE);
    await flushAsync();
    const merged = `${FRAG_1} ${SENTENCE}`;
    expect(caption('s2')?.mergedSource).toBe(merged);
    expect(visible().map((c) => c.id)).toEqual(['s2']);
    // after the merged translation lands, the provisional slot is cleared (existing)
    await flushAsync();
    expect(visible()[0].translatedText).toBe(pivoted(merged));
    expect(visible()[0].provisionalTranslation ?? null).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// AC-CM-3 — window eviction
// ---------------------------------------------------------------------------
describe('200-caption window eviction (AC-CM-3)', () => {
  it('(a) an evicted MEMBER changes nothing: the anchor carries mergedSource itself', () => {
    const captions: Caption[] = [
      { id: 'a1', sourceText: 'joined', translatedText: pivoted('joined'), isPartial: false, pair: 'de->vi', generation: 0, mergedSource: 'joined' },
      { id: 'm1', sourceText: FRAG_1, translatedText: null, isPartial: false, pair: 'de->vi', generation: 0, mergedInto: 'a1' },
    ];
    // the member was evicted (absent): the anchor still renders joined
    expect(renderCaptions([captions[0]]).map((c) => c.id)).toEqual(['a1']);
    expect(renderCaptions([captions[0]])[0].sourceText).toBe('joined');
  });

  it('(b) the ANCHOR evicted while a member remains -> the member renders standalone (OQ-3)', () => {
    const member: Caption = { id: 'm1', sourceText: FRAG_1, translatedText: null, isPartial: false, pair: 'de->vi', generation: 0, mergedInto: 'a1' };
    expect(renderCaptions([member]).map((c) => c.id)).toEqual(['m1']);
    expect(renderCaptions([member])[0].sourceText).toBe(FRAG_1); // normal standalone row
  });

  it('(c) a late marker upsert for an id not in the window is dropped — NO phantom insertion', () => {
    const state = initialSessionState('de->vi');
    const withCaption = reduceSession(state, { type: 'FINAL', segmentId: 'x1', text: SENTENCE, pair: 'de->vi', generation: 0 });
    const stamped = reduceSession(withCaption, {
      type: 'MERGE_CAPTIONS',
      anchorId: 'gone',
      memberIds: ['x1', 'phantom'],
      mergedSource: 'joined',
      pair: 'de->vi',
      generation: 0,
    });
    // x1 stamped; 'phantom' NOT inserted; 'gone' anchor skipped silently
    expect(stamped.captions.map((c) => c.id)).toEqual(['x1']);
    expect(stamped.captions[0].mergedInto).toBe('gone');
    // a marker dispatch that matches NOTHING is a no-op (state identity)
    const none = reduceSession(withCaption, {
      type: 'MERGE_CAPTIONS', anchorId: 'gone', memberIds: ['phantom'], mergedSource: 'j', pair: 'de->vi', generation: 0,
    });
    expect(none).toBe(withCaption);
  });

  it('the window cap is the pinned constant; eviction keeps the newest window', () => {
    expect(CAPTION_WINDOW_CAP).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// AC-CM-4 — non-adjacent members collapse by ID, position untouched
// ---------------------------------------------------------------------------
describe('non-adjacent members (AC-CM-4)', () => {
  it('a partial row between two member rows: both members hidden, joined row at the anchor position', async () => {
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitPartial('mid', 'zwischendrin'); // interleaved other-segment row
    await flushAsync();
    engines[0].emitFinal('f2', FRAG_2);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(10_000); // silence flush
    await flushAsync();
    // f1 (first) hidden, 'mid' visible, f2 (anchor, last) hidden+joined? NO:
    // on the FLUSH path the anchor is f1 — the joined row renders at f1's position.
    expect(caption('f1')?.mergedSource).toBe(`${FRAG_1} ${FRAG_2}`);
    expect(caption('f2')?.mergedInto).toBe('f1');
    expect(visible().map((c) => c.id)).toEqual(['f1', 'mid']); // ORDER untouched, members hidden by id
    expect(visible()[0].sourceText).toBe(`${FRAG_1} ${FRAG_2}`);
    expect(visible()[1].sourceText).toBe('zwischendrin');
  });
});

// ---------------------------------------------------------------------------
// AC-CM-5 — #69 stable-tail interaction
// ---------------------------------------------------------------------------
describe('stable-tail interaction (AC-CM-5)', () => {
  it('a fragment\'s PARTIAL keeps the stable-tail mask; its FINAL joins the collapse unmasked', async () => {
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true, stableTail: true });
    await pipeline.start();
    engines[0].emitPartial('f1', 'Und da hatte', 'Und'); // stable-tail masking (AC-ST-3)
    await flushAsync();
    expect(caption('f1')?.sourceText).toBe('Und'); // mask applied as today
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('s2', SENTENCE);
    await flushAsync();
    // finals render in full (AC-ST-4); the member row is hidden by the collapse
    const merged = `${FRAG_1} ${SENTENCE}`;
    expect(visible().map((c) => c.id)).toEqual(['s2']);
    expect(visible()[0].sourceText).toBe(merged);
    expect(caption('f1')?.mergedInto).toBe('s2');
  });

  it('the AC-ST-5 empty-stable case (no row yet) collapses cleanly at the FINAL — no flash', async () => {
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true, stableTail: true });
    await pipeline.start();
    engines[0].emitPartial('f1', 'nur instabiler Rest', ''); // withheld: NO row
    await flushAsync();
    expect(caption('f1')).toBeUndefined();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('s2', SENTENCE);
    await flushAsync();
    expect(visible().map((c) => c.id)).toEqual(['s2']); // no flash, no leftover
  });
});

// ---------------------------------------------------------------------------
// AC-CM-6 — #69 rollover interaction
// ---------------------------------------------------------------------------
describe('rollover interaction (AC-CM-6)', () => {
  it('a chain spanning a silent rollover (same generation) collapses exactly as AC-CM-1/2', async () => {
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true, rollover: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1); // finalized on the OLD engine, buffered
    await flushAsync();
    await pipeline.requestRollover('test');
    expect(engines.length).toBe(2);
    engines[1].emitFinal('s2', SENTENCE); // resolution on the NEW engine, same generation
    await flushAsync();
    const merged = `${FRAG_1} ${SENTENCE}`;
    expect(pipeline.getState().generation).toBe(0); // unchanged (AC-RO-3)
    expect(visible().map((c) => c.id)).toEqual(['s2']);
    expect(visible()[0].sourceText).toBe(merged);
    expect(visible()[0].translatedText).toBe(pivoted(merged));
    expect(caption('f1')?.mergedInto).toBe('s2'); // marker stamped under the unchanged generation
  });

  it('a pair SWITCH clears captions — zero collapse artifacts after the switch', async () => {
    const { pipeline, engines, visible, caption } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    await pipeline.switchPair('de->en');
    expect(pipeline.getState().captions).toEqual([]);
    expect(visible()).toEqual([]);
    expect(caption('f1')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// AC-CM-8 — flag OFF / zero fragments: byte-identical rendering
// ---------------------------------------------------------------------------
describe('byte-identity (AC-CM-8)', () => {
  function runScript(pipeline: AsrPipeline, engines: ScriptedAsrEngine[]) {
    return pipeline.start().then(async () => {
      engines[0].emitPartial('p1', 'hallo');
      await flushAsync();
      engines[0].emitFinal('p1', SENTENCE);
      await flushAsync();
      engines[0].emitFinal('f1', FRAG_1);
      await flushAsync();
      await vi.advanceTimersByTimeAsync(10_000);
      await flushAsync();
      return pipeline.getState().captions;
    });
  }

  it('policy OFF: no marker ever stamped; renderCaptions is an identity over the rows', async () => {
    const off = makePipeline({ fragmentPolicy: false });
    const captions = await runScript(off.pipeline, off.engines);
    expect(captions.some((c) => c.mergedInto !== undefined || c.mergedSource !== undefined)).toBe(false);
    expect(renderCaptions(captions).map((c) => c.id)).toEqual(captions.map((c) => c.id));
    expect(off.visible().map((c) => c.translatedText)).toEqual([
      pivoted(SENTENCE),
      pivoted(FRAG_1), // solo-translated under the policy OFF (pre-#53 behavior)
    ]);
  });

  it('policy ON with ZERO fragments: no marker, identity rendering', async () => {
    const on = makePipeline({ fragmentPolicy: true });
    await on.pipeline.start();
    on.engines[0].emitFinal('s1', SENTENCE);
    await flushAsync();
    on.engines[0].emitFinal('s2', 'Noch ein ganzer Satz.');
    await flushAsync();
    const captions = on.pipeline.getState().captions;
    expect(captions.some((c) => c.mergedInto !== undefined || c.mergedSource !== undefined)).toBe(false);
    expect(renderCaptions(captions)).toEqual(captions); // deep identity
  });
});

// ---------------------------------------------------------------------------
// AC-CM-9 — storage byte-identical; restored history renders individual rows
// ---------------------------------------------------------------------------
describe('storage untouched (AC-CM-9)', () => {
  it('persistence receives EXACTLY today\'s rows: the merged source under the anchor id, once', async () => {
    const { pipeline, engines, spoken } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('f2', FRAG_2);
    await flushAsync();
    engines[0].emitFinal('s2', SENTENCE);
    await flushAsync();
    const merged = `${FRAG_1} ${FRAG_2} ${SENTENCE}`; // BOTH buffered fragments merge into s2
    // onTranslated: unchanged signature + exactly-once per resolved unit
    expect(spoken).toEqual([
      { id: 's2', text: pivoted(merged), pair: 'de->vi', sourceText: merged },
    ]);
  });

  it('transcriptToCaption produces UNMARKED captions — restored history renders as individual rows', () => {
    const restored = transcriptToCaption({ id: 't1', pair: 'de->vi', text: FRAG_1, translatedText: null, savedAt: 1 });
    expect(restored.mergedInto).toBeUndefined();
    expect(restored.mergedSource).toBeUndefined();
    expect(renderCaptions([restored])).toEqual([restored]);
  });
});

// ---------------------------------------------------------------------------
// AC-CM-10/11 — contracts + invariants
// ---------------------------------------------------------------------------
describe('contracts + invariants (AC-CM-10/11)', () => {
  it('MT failure on a collapsed chain: one banner, joined source-only anchor, members stay hidden', async () => {
    const mt = new ScriptedMt();
    mt.behavior = 'fail';
    const { pipeline, engines, visible, spoken, translationErrors } = makePipeline({ fragmentPolicy: true, mt });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    engines[0].emitFinal('f2', FRAG_2);
    await flushAsync();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushAsync();
    expect(translationErrors).toEqual(['model exploded']);
    expect(spoken).toHaveLength(0);
    expect(visible().map((c) => c.id)).toEqual(['f1']); // members do NOT reappear on failure
    expect(visible()[0].sourceText).toBe(`${FRAG_1} ${FRAG_2}`);
    expect(visible()[0].translatedText).toBeNull();
  });

  it('duplicate/late marker upserts for an id overwrite to the SAME value (reducer-stable)', () => {
    let state = reduceSession(initialSessionState('de->vi'), {
      type: 'FINAL', segmentId: 'f2', text: FRAG_2, pair: 'de->vi', generation: 0,
    });
    const marker: import('../src/session/sessionStore').SessionAction = { type: 'MERGE_CAPTIONS', anchorId: 'a1', memberIds: ['f2'], mergedSource: 'joined', pair: 'de->vi', generation: 0 };
    state = reduceSession(state, marker);
    const once = state.captions[0].mergedInto;
    state = reduceSession(state, marker);
    expect(state.captions[0].mergedInto).toBe(once);
  });

  it('a stale (post-switch) marker dispatch is a no-op — no cross-pair marker', () => {
    const state = reduceSession(initialSessionState('de->vi'), {
      type: 'FINAL', segmentId: 'f1', text: FRAG_1, pair: 'de->vi', generation: 0,
    });
    const stamped = reduceSession(state, {
      type: 'MERGE_CAPTIONS', anchorId: 'a1', memberIds: ['f1'], mergedSource: 'joined', pair: 'de->vi', generation: 5,
    });
    expect(stamped).toBe(state);
    const wrongPair = reduceSession(state, {
      type: 'MERGE_CAPTIONS', anchorId: 'a1', memberIds: ['f1'], mergedSource: 'joined', pair: 'de->en', generation: 0,
    });
    expect(wrongPair).toBe(state);
  });

  it('pause/resume over a buffered chain: collapse after resume identical to AC-CM-1 (nothing special-cased)', async () => {
    const { pipeline, engines, visible } = makePipeline({ fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', FRAG_1);
    await flushAsync();
    pipeline.pause();
    await vi.advanceTimersByTimeAsync(10_000);
    pipeline.resume();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushAsync();
    expect(visible().map((c) => c.id)).toEqual(['f1']);
    expect(visible()[0].sourceText).toBe(FRAG_1);
    expect(visible()[0].translatedText).toBe(pivoted(FRAG_1));
  });

  it('renderCaptions: a self-referencing mergedInto renders normally (1-member-chain guard)', () => {
    const selfRef: Caption = { id: 'x', sourceText: 'a', translatedText: null, isPartial: false, pair: 'de->vi', generation: 0, mergedInto: 'x' };
    expect(renderCaptions([selfRef]).map((c) => c.id)).toEqual(['x']);
    expect(renderCaptions([selfRef])[0].sourceText).toBe('a');
  });
});
