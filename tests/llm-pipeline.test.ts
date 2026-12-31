/**
 * Issue #44 — LLM engine in the REAL pipeline (scripted ASR + scripted LLM
 * runtime). AC-LLM-1 (single direct pass), AC-LLM-3 (caption == engine
 * output), AC-LLM-4 (pipeline invariants: throttle, timeout guard, AC-8
 * stale-drop — pipeline code unchanged).
 */
import { describe, expect, it } from 'vitest';
import { AsrPipeline } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import { LatencyRecorder } from '../src/shared/latency';
import { LlmMtEngine } from '../src/mt/llm/llmEngine';
import type { LlmGenerateRequest, LlmRuntime } from '../src/mt/llm/runtime';
import type { Caption, Lang, LangPair } from '../src/shared/types';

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

/** Scripted LLM runtime: canned translations + controllable failure modes. */
class ScriptedLlmRuntime implements LlmRuntime {
  kind: 'webgpu' | 'cpu' = 'webgpu';
  requests: LlmGenerateRequest[] = [];
  outputs: string[] = [];
  behavior: 'ok' | 'hang' | 'fail' = 'ok';
  hold: { promise: Promise<void>; resolve: () => void } | null = null;
  disposed = 0;

  async load(): Promise<void> {}
  async generate(request: LlmGenerateRequest): Promise<string> {
    this.requests.push(request);
    if (this.hold) await this.hold.promise;
    if (this.behavior === 'hang') await new Promise(() => undefined);
    if (this.behavior === 'fail') throw new Error('GPU device lost');
    return this.outputs.length > 0 ? this.outputs.shift()! : `vi:${request.user.split('\n').pop()}`;
  }
  dispose(): void {
    this.disposed += 1;
  }
}

function flushAsync(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

function makeLlmPipeline(
  runtime: ScriptedLlmRuntime,
  opts: { pair?: LangPair; mtTimeoutMs?: number } = {},
) {
  const engine = new LlmMtEngine({
    createRuntime: async () => runtime,
    loadPackBytes: async () => new TextEncoder().encode('gguf-bytes'),
    now: () => 5,
  });
  const engines: ScriptedAsrEngine[] = [];
  const latency = new LatencyRecorder(() => 0);
  const spoken: Array<{ id: string; text: string; pair?: LangPair; sourceText?: string }> = [];
  const translationErrors: string[] = [];
  const pipeline = new AsrPipeline({
    getAsrEngine: (pair, _generation, cb) => {
      const asr = new ScriptedAsrEngine(pair.split('->')[0] as Lang);
      asr.cb = cb;
      engines.push(asr);
      return asr;
    },
    getMtEngine: async (mtPair) => {
      await engine.loadPair(mtPair); // engine context semantics (loadPair before use)
      return engine;
    },
    latency,
    onState: () => undefined,
    initialPair: opts.pair ?? 'de->vi',
    mtTimeoutMs: opts.mtTimeoutMs,
    onTranslated: (id, text, pair, sourceText) => spoken.push({ id, text, pair, sourceText }),
    onTranslationError: (m) => translationErrors.push(m),
  });
  const caption = (id: string): Caption | undefined =>
    pipeline.getState().captions.find((c) => c.id === id);
  return { pipeline, engines, latency, spoken, translationErrors, caption, engine };
}

describe('AC-LLM-1: direct single-pass de->vi in the pipeline', () => {
  it('ONE generation per FINAL; exactly one de->vi PassTiming; no English leg', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.outputs = ['Tôi có một con chó.', 'Cậu ấy tên là Max.', 'Cậu ấy cao.'];
    const { pipeline, engines, latency, spoken, caption } = makeLlmPipeline(runtime);

    await pipeline.start();
    engines[0].emitFinal('s1', 'ich habe einen hund');
    engines[0].emitFinal('s2', 'er heißt max');
    engines[0].emitFinal('s3', 'er ist groß');
    await flushAsync();

    // exactly ONE model call per finalized segment
    expect(runtime.requests).toHaveLength(3);
    // the recorded latency carries exactly ONE pass per segment — de->vi,
    // never an English pivot leg
    const report = latency.getReport();
    expect(report.translationLatencies).toHaveLength(3);
    for (const entry of report.translationLatencies) expect(entry.passes).toBe(1);
    // captions + TTS hook got the engine output (sanitized, single line)
    expect(caption('s3')?.translatedText).toBe('Cậu ấy cao.');
    expect(spoken.map((s) => s.text)).toEqual(['Tôi có một con chó.', 'Cậu ấy tên là Max.', 'Cậu ấy cao.']);
    // no pivot behavior anywhere: the model was never asked to route via English
    for (const request of runtime.requests) {
      expect(request.system).toContain('to Vietnamese');
      expect(request.system).not.toContain('English');
    }
  });

  it('AC-LLM-3: context is carried IN the prompt; caption shows exactly the engine output', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.outputs = ['Tôi có một con chó.', 'Cậu ấy tên là Max.'];
    const { pipeline, engines, spoken, translationErrors, caption } = makeLlmPipeline(runtime);

    await pipeline.start();
    engines[0].emitFinal('s1', 'ich habe einen hund');
    engines[0].emitFinal('s2', 'er heißt max');
    await flushAsync();

    // SECOND segment: the prompt contains BOTH prior context sentences...
    const second = runtime.requests[1];
    expect(second.user).toContain('ich habe einen hund');
    expect(second.user).toContain('Context (previous sentences, do not translate):');
    expect(second.user).toContain('Sentence to translate:');
    // ...and the caption is EXACTLY the final-sentence translation — no
    // stripped-context artifact, no strip failure
    expect(caption('s2')?.translatedText).toBe('Cậu ấy tên là Max.');
    expect(translationErrors).toEqual([]);
    expect(spoken[1].text).toBe('Cậu ấy tên là Max.');
  });
});

describe('AC-LLM-4: pipeline invariants apply to LLM translations unchanged', () => {
  it('provisional (partial) translations also go through the LLM as single-line passes', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.outputs = ['vi:Ciao wie gehts'];
    const { pipeline, engines, caption } = makeLlmPipeline(runtime);
    await pipeline.start();
    engines[0].cb.onPartial('p1', 'ciao wie geht', 0);
    await new Promise((r) => setTimeout(r, 5)); // throttle dispatch (async)
    expect(runtime.requests).toHaveLength(1);
    // provisional input has NO context block — bare sentence
    expect(runtime.requests[0].user).toBe('Sentence to translate:\nciao wie geht');
    expect(caption('p1')?.provisionalTranslation).toBe('vi:Ciao wie gehts');
  });

  it('LLM hang > MT_TIMEOUT_MS degrades to the visible translation-error banner', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.behavior = 'hang';
    const { pipeline, engines, translationErrors, spoken } = makeLlmPipeline(runtime, { mtTimeoutMs: 25 });
    await pipeline.start();
    engines[0].emitFinal('s1', 'ich habe einen hund');
    await new Promise((r) => setTimeout(r, 60));
    expect(translationErrors).toHaveLength(1);
    expect(translationErrors[0]).toContain('did not complete within');
    expect(spoken).toEqual([]); // nothing dispatched, session alive
  });

  it('AC-8 stale-drop: an in-flight LLM pass is dropped after a pair switch', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.outputs = ['zu spät'];
    const { pipeline, engines, spoken, caption } = makeLlmPipeline(runtime, { pair: 'de->vi' });
    await pipeline.start();
    // hold the FIRST translation in flight...
    const gate = { promise: Promise.resolve(), resolve: () => undefined } as { promise: Promise<void>; resolve: () => void };
    gate.promise = new Promise<void>((res) => {
      gate.resolve = res;
    });
    runtime.hold = gate;
    engines[0].emitFinal('s1', 'ich habe einen hund');
    await flushAsync(); // let the pass start
    // ...switch pairs mid-flight...
    await pipeline.switchPair('en->de');
    gate.resolve();
    runtime.hold = null;
    await flushAsync();
    // ...the stale result is dropped (AC-8): no dispatch, no TTS
    expect(spoken).toEqual([]);
    expect(caption('s1')).toBeUndefined();
    // and the NEW pair's engine got a fresh ASR instance (generation bump)
    expect(engines).toHaveLength(2);
    expect(engines[1].language).toBe('en');
  });

  it('empty/degenerate FINAL triggers NO LLM call (material gate)', async () => {
    const runtime = new ScriptedLlmRuntime();
    const { pipeline, engines } = makeLlmPipeline(runtime);
    await pipeline.start();
    engines[0].emitFinal('s1', '   ');
    await flushAsync();
    expect(runtime.requests).toHaveLength(0);
  });
});
