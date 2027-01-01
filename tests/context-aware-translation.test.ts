/**
 * Issue #42 — context-aware live translation (AC-CX-1..AC-CX-12).
 * Scripted-engine style (tests/pipeline.test.ts): a scripted ASR engine drives
 * FINAL events, a scripted line-wise MtEngine records its inputs so the
 * context assembly, per-pass carriage, output stripping, window eviction,
 * lifecycle and failure paths are all verified headless.
 */
import { describe, expect, it, vi } from 'vitest';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import { LatencyRecorder } from '../src/shared/latency';
import { CAPTION_WINDOW_CAP } from '../src/session/sessionStore';
import {
  buildContextAwareMtInput,
  selectContextWithinBudget,
  stripContextTranslation,
  CONTEXT_CHAR_BUDGET,
  CONTEXT_WINDOW_MAX,
} from '../src/mt/context';
import { mapTinyAsrEvents } from '../src/asr/tinyasr';
import type { MtEngine } from '../src/mt/translator';
import type { Caption, Lang, LangPair } from '../src/shared/types';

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
  emitFinal(id: string, text: string): void {
    this.cb.onFinal(id, text, 0, 10);
  }
}

type MtBehavior = 'ok' | 'hang' | 'fail' | 'merge-lines';

/**
 * Scripted MT that translates each '\n'-separated sentence independently —
 * modelling a well-behaved engine that carries the whole context block
 * (context + segment N) through the pass in THIS hop's language. Records
 * every call so tests assert on the exact MT input (AC-CX-1/4).
 */
class ScriptedMt implements MtEngine {
  calls: Array<{ text: string; from: Lang; to: Lang }> = [];
  behavior: MtBehavior = 'ok';
  private gate: { promise: Promise<void>; resolve: () => void } | null = null;

  async loadPair(): Promise<void> {}
  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    this.calls.push({ text, from, to });
    if (this.gate) await this.gate.promise; // held in flight until released
    if (this.behavior === 'hang') await new Promise(() => undefined); // never settles
    if (this.behavior === 'fail') throw new Error('model exploded');
    if (this.behavior === 'merge-lines') return `${from}>${to}:${text.split('\n').join(' ')}`;
    return text
      .split('\n')
      .map((line) => `${from}>${to}:${line}`)
      .join('\n');
  }
  hold(): { promise: Promise<void>; resolve: () => void } {
    const gate = { promise: undefined as unknown as Promise<void>, resolve: () => {} };
    gate.promise = new Promise<void>((res) => {
      gate.resolve = res;
    });
    this.gate = gate;
    return gate;
  }
}

function flushAsync() {
  return new Promise((r) => setTimeout(r, 0));
}

function makePipeline(
  mt: ScriptedMt,
  opts: { pair?: LangPair; mtTimeoutMs?: number; initialCaptions?: Caption[] } = {},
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
    initialPair: opts.pair,
    mtTimeoutMs: opts.mtTimeoutMs,
    initialCaptions: opts.initialCaptions,
    onTranslated: (id, text, pair, sourceText) => spoken.push({ id, text, pair, sourceText }),
    onTranslationError: (m) => translationErrors.push(m),
  });
  const caption = (id: string) => pipeline.getState().captions.find((c) => c.id === id);
  return { pipeline, engines, latency, spoken, translationErrors, caption };
}

// ---------------------------------------------------------------------------
// Pure helpers (context assembly + output stripping)
// ---------------------------------------------------------------------------
describe('context-aware MT helpers (issue #42)', () => {
  it('buildContextAwareMtInput: no context is byte-identical; with context oldest-first + delimiter (AC-CX-1/6)', () => {
    expect(buildContextAwareMtInput([], 'Er ist groß.')).toBe('Er ist groß.');
    expect(buildContextAwareMtInput(['Ich habe einen Hund.'], 'Er ist groß.')).toBe(
      'Ich habe einen Hund.\nEr ist groß.',
    );
    expect(
      buildContextAwareMtInput(['Ich habe einen Hund.', 'Er heißt Max.'], 'Er ist groß.'),
    ).toBe('Ich habe einen Hund.\nEr heißt Max.\nEr ist groß.');
  });

  it('buildContextAwareMtInput: newlines inside sentences collapse to spaces (edge case)', () => {
    expect(buildContextAwareMtInput(['zeile eins'], 'zeile\nzwei')).toBe('zeile eins\nzeile zwei');
  });

  it('selectContextWithinBudget: drops whole sentences from the oldest side, never mid-word (AC-CX-3)', () => {
    const sentA = 'eins '.repeat(60).trim(); // 299 chars
    const sentB = 'zwei '.repeat(60).trim(); // 299 chars
    // A + B (599 chars incl. delimiter) exceed the budget -> A (oldest) dropped WHOLE.
    expect(selectContextWithinBudget([sentA, sentB])).toEqual([sentB]);
    expect(selectContextWithinBudget([sentB])).toEqual([sentB]);
    // Oldest-first order is preserved.
    expect(selectContextWithinBudget(['a', 'bb', 'ccc'])).toEqual(['a', 'bb', 'ccc']);
  });

  it('selectContextWithinBudget: a single over-budget sentence keeps its newest text, head-truncated at a word boundary', () => {
    const sent = 'wort '.repeat(120).trim(); // 599 chars > 512
    const picked = selectContextWithinBudget([sent]);
    expect(picked).toHaveLength(1);
    expect(picked[0].length).toBeLessThanOrEqual(CONTEXT_CHAR_BUDGET);
    // The cut happened at a space: every kept token is a complete word.
    expect(picked[0].split(' ').every((w) => w === 'wort')).toBe(true);
    expect(picked[0].endsWith('wort')).toBe(true);
  });

  it('stripContextTranslation: only segment N\'s line survives; malformed output degrades to MT failure (AC-CX-2)', () => {
    expect(stripContextTranslation('en>vi:de>en:Er ist groß.', 0)).toBe('en>vi:de>en:Er ist groß.');
    expect(stripContextTranslation('c1\nc2\nsatz', 2)).toBe('satz');
    expect(() => stripContextTranslation('c1 satz merged', 1)).toThrow(/could not be stripped/);
    expect(() => stripContextTranslation('c1\nc2', 2)).toThrow(/could not be stripped/);
  });

  it('stripContextTranslation is LENIENT on extra lines: the LAST line (the fresh translation) wins (device-QA, issue #49)', () => {
    // model translated the context too (2 context -> 5 lines): recoverable
    expect(stripContextTranslation('c1-übersetzt\nc2-übersetzt\nZwischensatz.\nNoch einer.\nsatz', 2)).toBe('satz');
    // model split the sentence into two lines: the last fragment is returned
    expect(stripContextTranslation('c1\nsatz-fragment-1\nsatz-fragment-2', 1)).toBe('satz-fragment-2');
    // exact-count output is unchanged (last line == segment N's line)
    expect(stripContextTranslation('c1\nc2\nc3\nsatz', 3)).toBe('satz');
  });
});

// ---------------------------------------------------------------------------
// AC-CX-1 / AC-CX-3 / AC-CX-6 — context assembly (bounded window, oldest-first)
// ---------------------------------------------------------------------------
describe('AsrPipeline context assembly (issue #42)', () => {
  it('AC-CX-6 + AC-CX-1: first final has no context (byte-identical input); the next final is preceded by it, oldest-first', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await flushAsync();
    engines[0].emitFinal('s2', 'Er ist groß.');
    await flushAsync();
    engines[0].emitFinal('s3', 'Er heißt Max.');
    await flushAsync();

    expect(mt.calls[0]).toEqual({ text: 'Ich habe einen Hund.', from: 'de', to: 'en' });
    expect(mt.calls[1].text).toBe('Ich habe einen Hund.\nEr ist groß.');
    expect(mt.calls[2].text).toBe('Ich habe einen Hund.\nEr ist groß.\nEr heißt Max.');
    expect(pipeline.contextSentences()).toEqual(['Ich habe einen Hund.', 'Er ist groß.', 'Er heißt Max.'].slice(1));
  });

  it('AC-CX-3: window eviction — only the 2 most recent finalized sentences are context, buffer stays bounded', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Eins.');
    engines[0].emitFinal('s2', 'Zwei.');
    engines[0].emitFinal('s3', 'Drei.');
    engines[0].emitFinal('s4', 'Vier.');
    for (let i = 0; i < 10; i++) await flushAsync();

    // The 4th final must NOT see the 1st sentence.
    expect(mt.calls[3].text).toBe('Zwei.\nDrei.\nVier.');
    // Bounded buffer: a long session never grows past CONTEXT_WINDOW_MAX.
    for (let i = 0; i < 50; i++) engines[0].emitFinal(`m${i}`, `Mehr satz ${i}.`);
    for (let i = 0; i < 10; i++) await flushAsync();
    expect(pipeline.contextSentences().length).toBe(CONTEXT_WINDOW_MAX);
    expect(pipeline.contextSentences()).toEqual(['Mehr satz 48.', 'Mehr satz 49.']);
  });

  it('edge case: empty/whitespace-only FINAL neither enters the context buffer nor triggers MT', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    engines[0].emitFinal('s1', '   ');
    await flushAsync();
    expect(mt.calls).toHaveLength(0); // no MT pass burned on ''
    expect(pipeline.contextSentences()).toEqual([]); // no context slot consumed
    engines[0].emitFinal('s2', 'Er ist groß.');
    await flushAsync();
    expect(mt.calls[0].text).toBe('Er ist groß.'); // the next FINAL gets NO context from it
  });
});

// ---------------------------------------------------------------------------
// AC-CX-2 / AC-CX-4 — output stripping + pivot carriage
// ---------------------------------------------------------------------------
describe('AsrPipeline output stripping and pivot carriage (issue #42)', () => {
  it('AC-CX-4: de->vi stays exactly 2 passes — de context in pass 1, en context in pass 2', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, latency } = makePipeline(mt, { pair: 'de->vi' });
    const finalSpy = vi.spyOn(latency, 'markSegmentFinalized');
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await flushAsync();
    engines[0].emitFinal('s2', 'Er ist groß.');
    await flushAsync();

    expect(mt.calls).toHaveLength(4); // 2 finals x exactly 2 passes
    expect(mt.calls[0]).toEqual({ text: 'Ich habe einen Hund.', from: 'de', to: 'en' });
    // Final #2, pass 1: the de context travels inside the input text.
    expect(mt.calls[2]).toEqual({ text: 'Ich habe einen Hund.\nEr ist groß.', from: 'de', to: 'en' });
    // Pass 2 receives the pass-1 OUTPUT: the context carried in the pivot hop's language.
    expect(mt.calls[3]).toEqual({
      text: 'de>en:Ich habe einen Hund.\nde>en:Er ist groß.',
      from: 'en',
      to: 'vi',
    });
    // Per-pass timings still recorded (2 passes, as today).
    expect(finalSpy).toHaveBeenCalledTimes(2);
    expect(finalSpy.mock.calls[1][1]).toHaveLength(2);
  });

  it('AC-CX-4: a direct pair stays exactly 1 pass (context in that single pass)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await flushAsync();
    engines[0].emitFinal('s2', 'Er ist groß.');
    await flushAsync();
    expect(mt.calls).toEqual([
      { text: 'Ich habe einen Hund.', from: 'de', to: 'en' },
      { text: 'Ich habe einen Hund.\nEr ist groß.', from: 'de', to: 'en' },
    ]);
  });

  it('AC-CX-2: only segment N\'s translation is dispatched/stored/spoken — context never leaks', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken, caption, latency } = makePipeline(mt, { pair: 'de->vi' });
    const renderSpy = vi.spyOn(latency, 'markTranslationRendered');
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await flushAsync();
    engines[0].emitFinal('s2', 'Er ist groß.');
    await flushAsync();

    const c2 = caption('s2')!;
    expect(c2.translatedText).toBe('en>vi:de>en:Er ist groß.'); // segment N only
    expect(c2.translatedText).not.toContain('Ich habe einen Hund');
    expect(c2.sourceText).toBe('Er ist groß.'); // transcript keeps the source, not the context
    // onTranslated: exactly once per final, only segment N's translation (AC-TTS-2).
    expect(spoken).toEqual([
      { id: 's1', text: 'en>vi:de>en:Ich habe einen Hund.', pair: 'de->vi', sourceText: 'Ich habe einen Hund.' },
      { id: 's2', text: 'en>vi:de>en:Er ist groß.', pair: 'de->vi', sourceText: 'Er ist groß.' },
    ]);
    expect(renderSpy).toHaveBeenCalledTimes(2);
  });

  it('edge case: malformed (merged) pivot output degrades to the MT-failure banner, never duplicated prose', async () => {
    const mt = new ScriptedMt();
    mt.behavior = 'merge-lines'; // context + sentence merged onto one line
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pipeline, engines, caption, translationErrors } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.'); // no context yet -> strips fine
    await flushAsync();
    expect(caption('s1')?.translatedText).toBe('de>en:Ich habe einen Hund.');

    engines[0].emitFinal('s2', 'Er ist groß.'); // context present -> strip impossible
    await flushAsync();
    expect(translationErrors).toHaveLength(1);
    expect(translationErrors[0]).toContain('could not be stripped');
    expect(caption('s2')?.translatedText).toBeNull(); // no duplicated prose dispatched
    expect(caption('s2')?.sourceText).toBe('Er ist groß.'); // transcript keeps the source
    errorSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// AC-CX-5 — minimal punctuation/casing pass on FINAL text (ASR mapping layer)
// ---------------------------------------------------------------------------
describe('finalizeText / mapTinyAsrEvents punctuation+casing pass (issue #42 AC-CX-5)', () => {
  it('commit (FINAL) events are normalized: first word capitalized, terminal punctuation appended, whitespace collapsed, no words touched', () => {
    const commit = (words: Array<{ text: string; join?: boolean }>) =>
      mapTinyAsrEvents([{ type: 'commit', words: words.map((w) => ({ ...w, start: 0, end: 1 })) }]).finals[0]?.text;

    expect(commit([{ text: 'hallo' }, { text: 'welt' }])).toBe('Hallo welt.'); // run-on + lowercase + unterminated
    expect(commit([{ text: 'Guten Morgen?' }])).toBe('Guten Morgen?'); // already terminated: unchanged
    expect(commit([{ text: 'Guten Morgen.' }])).toBe('Guten Morgen.');
    expect(commit([{ text: 'das\nkostet' }, { text: '  neunzehn  ' }])).toBe('Das kostet neunzehn.'); // newlines/whitespace collapsed
    expect(commit([{ text: '19,' }, { text: '99', join: true }, { text: 'euro' }])).toBe('19,99 euro.'); // no words inserted/removed
    expect(commit([{ text: '…' }])).toBe('…'); // already terminal
  });

  it('partial (streaming) events are NOT normalized — their text is unchanged', () => {
    const mapped = mapTinyAsrEvents([
      { type: 'partial', open: [{ text: 'hallo' }, { text: 'welt' }] },
    ]);
    expect(mapped.partials[0]?.text).toBe('hallo welt'); // no capitalization, no terminal '.'
  });
});

// ---------------------------------------------------------------------------
// AC-CX-7 / AC-CX-10 — context lifecycle (switch / pause / stop / dispose)
// ---------------------------------------------------------------------------
describe('AsrPipeline context lifecycle (issue #42)', () => {
  it('AC-CX-7: switchPair clears the context buffer; the first FINAL after the switch gets no context', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await flushAsync();
    expect(pipeline.contextSentences()).toHaveLength(1);

    await pipeline.switchPair('de->vi');
    expect(pipeline.contextSentences()).toEqual([]); // cleared with the generation bump

    engines[1].emitFinal('s2', 'Guten Morgen.');
    await flushAsync();
    expect(mt.calls[1].text).toBe('Guten Morgen.'); // no stale de context carried over
  });

  it('AC-CX-7: an in-flight context-aware result from the old generation is dropped (stale-guard as today)', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, spoken } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    const gate = mt.hold();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.'); // context-aware translation held in flight
    await flushAsync();
    await pipeline.switchPair('de->vi');
    gate.resolve();
    await flushAsync();
    await flushAsync();
    expect(spoken).toEqual([]); // stale result dropped exactly as today
    expect(mt.calls).toHaveLength(1); // never re-run on the new pair
  });

  it('AC-CX-10: pause/resume RETAINS the context; stop/dispose clear it; no reseed from restored captions', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await flushAsync();

    pipeline.pause();
    pipeline.resume();
    engines[0].emitFinal('s2', 'Er ist groß.'); // coherence continues after resume
    await flushAsync();
    expect(mt.calls[1].text).toBe('Ich habe einen Hund.\nEr ist groß.'); // retained
    expect(pipeline.contextSentences()).toEqual(['Ich habe einen Hund.', 'Er ist groß.']);

    await pipeline.stop();
    expect(pipeline.contextSentences()).toEqual([]); // cleared on stop
    await pipeline.start();
    engines[0].emitFinal('s3', 'Neuer anfang.');
    await flushAsync();
    expect(mt.calls[2].text).toBe('Neuer anfang.'); // restart begins with an empty context

    pipeline.dispose();
    expect(pipeline.contextSentences()).toEqual([]); // cleared on dispose
  });

  it('AC-CX-10: boot-restored captions never seed the context buffer', async () => {
    const mt = new ScriptedMt();
    const restored: Caption[] = [
      { id: 'old', sourceText: 'Alter satz.', translatedText: 'old', isPartial: false, pair: 'de->en', generation: 0 },
    ];
    const { pipeline, engines } = makePipeline(mt, { pair: 'de->en', initialCaptions: restored });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await flushAsync();
    expect(mt.calls[0].text).toBe('Ich habe einen Hund.'); // not reseeded from persisted transcripts
    expect(pipeline.contextSentences()).toEqual(['Ich habe einen Hund.']);
  });
});

// ---------------------------------------------------------------------------
// AC-CX-8 / AC-CX-11 — failure paths
// ---------------------------------------------------------------------------
describe('AsrPipeline context-aware failure paths (issue #42)', () => {
  it('AC-CX-8: a hung context-aware MT still rejects within mtTimeoutMs — one banner, one call, no second timer', async () => {
    const mt = new ScriptedMt();
    mt.behavior = 'hang';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pipeline, engines, caption, translationErrors } = makePipeline(mt, { pair: 'de->en', mtTimeoutMs: 50 });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await new Promise((r) => setTimeout(r, 120)); // > mtTimeoutMs

    expect(translationErrors).toEqual([
      'Translation did not complete within 0s — check the model packs / engine state, then retry or switch pair.',
    ]);
    expect(caption('s1')?.translatedText).toBeNull(); // transcript keeps the finalized source text
    expect(caption('s1')?.sourceText).toBe('Ich habe einen Hund.');
    expect(mt.calls).toHaveLength(1); // exactly ONE translateWithTimings call — context added no passes
    errorSpy.mockRestore();
  });

  it('AC-CX-11: a failed/timed-out FINAL still entered the context buffer; the next FINAL receives it', async () => {
    const mt = new ScriptedMt();
    mt.behavior = 'fail';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pipeline, engines, translationErrors } = makePipeline(mt, { pair: 'de->en' });
    await pipeline.start();
    engines[0].emitFinal('s1', 'Ich habe einen Hund.');
    await flushAsync();
    expect(translationErrors).toHaveLength(1); // failure surfaces only via the banner
    expect(pipeline.contextSentences()).toEqual(['Ich habe einen Hund.']); // entered at FINAL dispatch

    mt.behavior = 'ok';
    engines[0].emitFinal('s2', 'Er ist groß.');
    await flushAsync();
    expect(mt.calls[1].text).toBe('Ich habe einen Hund.\nEr ist groß.'); // context not corrupted
    errorSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// AC-CX-9 — caption/transcript/TTS flow unchanged
// ---------------------------------------------------------------------------
describe('AsrPipeline caption/TTS flow unchanged (issue #42 AC-CX-9)', () => {
  it('onTranslated fires exactly once per finalized segment with the same argument order; the caption window stays capped', async () => {
    const mt = new ScriptedMt();
    const { pipeline, engines, latency, spoken } = makePipeline(mt, { pair: 'de->en' });
    const finalSpy = vi.spyOn(latency, 'markSegmentFinalized');
    const renderSpy = vi.spyOn(latency, 'markTranslationRendered');
    await pipeline.start();
    const N = CAPTION_WINDOW_CAP + 5;
    for (let i = 0; i < N; i++) engines[0].emitFinal(`s${i}`, `Satz nummer ${i}.`);
    for (let i = 0; i < 10; i++) await flushAsync();

    expect(spoken).toHaveLength(N); // exactly once per finalized segment
    expect(finalSpy).toHaveBeenCalledTimes(N);
    expect(renderSpy).toHaveBeenCalledTimes(N);
    expect(spoken[N - 1]).toEqual({
      id: `s${N - 1}`,
      text: 'de>en:Satz nummer 204.', // only segment N's translation (context stripped)
      pair: 'de->en',
      sourceText: 'Satz nummer 204.',
    });
    const state = pipeline.getState();
    expect(state.captions.length).toBe(CAPTION_WINDOW_CAP); // render window unchanged
    expect(state.captions.every((c) => c.translatedText !== null)).toBe(true);
  });
});
