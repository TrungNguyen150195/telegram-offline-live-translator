/**
 * Issue #44 — LLM MT engine unit tests (mocked/scripted runtime).
 * Covers AC-LLM-2 (prompt construction), AC-LLM-3 (no stripped-context
 * artifact), the output sanitizer edge cases, and the visible
 * LLM -> Bergamot fallback wrapper (AC-LLM-7/8).
 */
import { describe, expect, it, vi } from 'vitest';
import { LlmMtEngine } from '../src/mt/llm/llmEngine';
import { FallbackMtEngine } from '../src/mt/llm/llmFallback';
import {
  buildLlmPrompt,
  buildLlmSystemInstruction,
  parseContextInput,
  sanitizeLlmOutput,
} from '../src/mt/llm/prompt';
import type { LlmGenerateRequest, LlmRuntime } from '../src/mt/llm/runtime';
import { translateWithTimings } from '../src/mt/translator';
import type { MtEngine } from '../src/mt/translator';
import type { PassTiming } from '../src/shared/latency';

/** Scripted LLM runtime: records every request, replays canned outputs. */
class ScriptedLlmRuntime implements LlmRuntime {
  kind: 'webgpu' | 'cpu' = 'webgpu';
  requests: LlmGenerateRequest[] = [];
  loadCalls = 0;
  loadedBytes: Uint8Array | null = null;
  disposed = 0;
  outputs: string[] = [];
  behavior: 'ok' | 'hang' | 'fail' = 'ok';
  hold: { promise: Promise<void>; resolve: () => void } | null = null;

  async load(modelBytes: Uint8Array): Promise<void> {
    this.loadCalls += 1;
    this.loadedBytes = modelBytes;
    if (this.behavior === 'fail') throw new Error('GPU device lost');
  }

  async generate(request: LlmGenerateRequest): Promise<string> {
    this.requests.push(request);
    if (this.hold) await this.hold.promise;
    if (this.behavior === 'hang') await new Promise(() => undefined);
    if (this.behavior === 'fail') throw new Error('GPU device lost');
    const out = this.outputs.length > 0 ? this.outputs.shift()! : `[vi] ${request.user.split('\n').pop()}`;
    return out;
  }

  dispose(): void {
    this.disposed += 1;
  }
}

function engineWith(runtime: ScriptedLlmRuntime, packBytes: Uint8Array | null = new TextEncoder().encode('gguf-bytes')) {
  return new LlmMtEngine({
    createRuntime: async () => runtime,
    loadPackBytes: async () => packBytes ?? undefined,
    now: () => 42,
  });
}

describe('LLM prompt construction (AC-LLM-2)', () => {
  it('system instruction restricts output to the translation only, per direction', () => {
    expect(buildLlmSystemInstruction('de', 'vi')).toBe(
      "You are a translation engine. Translate the user's German text to Vietnamese. " +
        'Output ONLY the translation, nothing else.\n\n' +
        'Examples:\n' +
        'German: Guten Morgen! Wie geht es dir heute?\n' +
        'Vietnamese: Chào buổi sáng! Hôm nay bạn thế nào?\n' +
        'German: Vergiss nicht, die Tür abzuschließen, wenn du gehst.\n' +
        'Vietnamese: Đừng quên khóa cửa khi bạn ra ngoài.',
    );
    expect(buildLlmSystemInstruction('vi', 'de')).toBe(
      "You are a translation engine. Translate the user's Vietnamese text to German. " +
        'Output ONLY the translation, nothing else.\n\n' +
        'Examples:\n' +
        'Vietnamese: Đừng quên khóa cửa khi bạn ra ngoài.\n' +
        'German: Vergessen Sie nicht, die Tür abzuschließen, wenn Sie hinausgehen.\n' +
        'Vietnamese: Bác sĩ khuyên tôi nên ngủ sớm hơn và uống nhiều nước.\n' +
        'German: Der Arzt rät mir, früher zu schlafen und mehr Wasser zu trinken.',
    );
  });

  it('few-shot examples are direction-specific (de->vi vs vi->de) and keep the only-translation contract', () => {
    const deVi = buildLlmSystemInstruction('de', 'vi');
    const viDe = buildLlmSystemInstruction('vi', 'de');
    // each direction carries exactly its OWN verified example pairs
    expect(deVi).toContain('Examples:\nGerman: Guten Morgen! Wie geht es dir heute?');
    expect(deVi).toContain('Vietnamese: Đừng quên khóa cửa khi bạn ra ngoài.');
    expect(deVi).not.toContain('Der Arzt rät mir'); // vi->de example must not leak into de->vi
    expect(viDe).toContain('Examples:\nVietnamese: Đừng quên khóa cửa khi bạn ra ngoài.');
    expect(viDe).toContain('German: Der Arzt rät mir, früher zu schlafen und mehr Wasser zu trinken.');
    expect(viDe).not.toContain('Guten Morgen');
    // the base contract survives (both directions)
    for (const s of [deVi, viDe]) {
      expect(s).toContain('Output ONLY the translation, nothing else.');
    }
  });

  it('non-LLM directions (en pairs use Bergamot) get the bare instruction without examples', () => {
    const enDe = buildLlmSystemInstruction('en', 'de');
    expect(enDe).toBe(
      "You are a translation engine. Translate the user's English text to German. Output ONLY the translation, nothing else.",
    );
    expect(enDe).not.toContain('Examples:');
  });

  it('prompt marks context sentences and the sentence to translate (AC-LLM-2b/2c)', () => {
    const prompt = buildLlmPrompt(['Ich habe einen Hund.', 'Er heißt Max.'], 'Er ist groß.', 'de', 'vi');
    expect(prompt.system).toContain('Output ONLY the translation');
    expect(prompt.user).toContain('Context (previous sentences, do not translate):');
    expect(prompt.user).toContain('Ich habe einen Hund.');
    expect(prompt.user).toContain('Er heißt Max.');
    expect(prompt.user).toContain('Sentence to translate:');
    expect(prompt.user).toContain('Er ist groß.');
    // context first, sentence last
    expect(prompt.user.indexOf('Ich habe einen Hund.')).toBeLessThan(prompt.user.indexOf('Er ist groß.'));
  });

  it('no context: only the sentence block (first segment / provisional path)', () => {
    const prompt = buildLlmPrompt([], 'Guten Morgen.', 'de', 'vi');
    expect(prompt.user).not.toContain('Context');
    expect(prompt.user).toBe('Sentence to translate:\nGuten Morgen.');
  });

  it('parseContextInput splits context vs sentence; single line has no context', () => {
    expect(parseContextInput('a\nb\nc')).toEqual({ context: ['a', 'b'], sentence: 'c' });
    expect(parseContextInput('only sentence')).toEqual({ context: [], sentence: 'only sentence' });
  });

  it('engine sends system+user to the runtime with bounded generation params', async () => {
    const runtime = new ScriptedLlmRuntime();
    const engine = engineWith(runtime);
    await engine.loadPair('de->vi');
    await engine.translate('Ich habe einen Hund.\nEr ist groß.', 'de', 'vi');
    expect(runtime.requests).toHaveLength(1);
    expect(runtime.requests[0].system).toContain('Output ONLY the translation');
    expect(runtime.requests[0].user).toContain('Context (previous sentences, do not translate):');
    expect(runtime.requests[0].user).toContain('Er ist groß.');
    expect(runtime.requests[0].maxTokens).toBeGreaterThan(0);
    expect(runtime.requests[0].temperature).toBeLessThan(0.5);
  });
});

describe('LlmMtEngine output contract (AC-LLM-3 edge cases)', () => {
  it('context-carrying call: echoed context lines + fresh translation last (strip-safe)', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.outputs = ['  Tôi có một con chó.  '];
    const engine = engineWith(runtime);
    await engine.loadPair('de->vi');
    const out = await engine.translate('Ich habe einen Hund.\nEr ist groß.', 'de', 'vi');
    expect(out.split('\n')).toEqual(['Ich habe einen Hund.', 'Tôi có một con chó.']);
  });

  it('single-line call (provisional path) returns the bare translation', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.outputs = ['Chào buổi sáng.'];
    const engine = engineWith(runtime);
    await engine.loadPair('de->vi');
    expect(await engine.translate('Guten Morgen.', 'de', 'vi')).toBe('Chào buổi sáng.');
  });

  it('translateWithTimings override: exactly ONE pass from->to, no pivot leg', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.outputs = ['một câu'];
    const engine = engineWith(runtime);
    await engine.loadPair('de->vi');
    const result = await translateWithTimings(engine, 'Ein Satz.', 'de', 'vi');
    expect(result.passes).toHaveLength(1);
    expect(result.passes[0]).toMatchObject({ from: 'de', to: 'vi' });
    expect(result.passes.some((p: PassTiming) => p.from === 'en' || p.to === 'en')).toBe(false);
  });

  it('loadPair rejects en pairs (Bergamot keeps them) and missing packs are actionable', async () => {
    const engine = engineWith(new ScriptedLlmRuntime(), null);
    await expect(engine.loadPair('de->en')).rejects.toThrow(/de<->vi/);
    await expect(engine.loadPair('de->vi')).rejects.toThrow(/llm-qwen3-1.7b-q4/);
  });

  it('runtime load failure is retryable on the next loadPair (no poisoned cache)', async () => {
    const runtime = new ScriptedLlmRuntime();
    runtime.behavior = 'fail';
    const engine = new LlmMtEngine({
      createRuntime: async () => runtime,
      loadPackBytes: async () => new TextEncoder().encode('gguf'),
    });
    await expect(engine.loadPair('de->vi')).rejects.toThrow('GPU device lost');
    runtime.behavior = 'ok';
    await engine.loadPair('de->vi'); // retry succeeds
    expect(runtime.loadCalls).toBe(2);
  });

  it('dispose terminates the runtime (pair-switch hygiene)', async () => {
    const runtime = new ScriptedLlmRuntime();
    const engine = engineWith(runtime);
    await engine.loadPair('de->vi');
    engine.dispose();
    expect(runtime.disposed).toBe(1);
  });
});

describe('sanitizeLlmOutput (edge case: markdown/quotes/echo/reasoning)', () => {
  it('strips markdown fences (keeping fenced content)', () => {
    expect(sanitizeLlmOutput('```vi\nTôi có một con chó.\n```')).toBe('Tôi có một con chó.');
    expect(sanitizeLlmOutput('```\nGuten Tag\n```')).toBe('Guten Tag');
  });

  it('strips reasoning think blocks (Qwen3)', () => {
    const thinkOpen = '<' + 'think>';
    const thinkClose = '</' + 'think>';
    expect(sanitizeLlmOutput(`${thinkOpen}der Hund = con chó...${thinkClose}Tôi có một con chó.`)).toBe(
      'Tôi có một con chó.',
    );
  });

  it('strips Translation: labels, wrapping quotes and collapses lines', () => {
    expect(sanitizeLlmOutput('Translation: Tôi có một con chó.')).toBe('Tôi có một con chó.');
    expect(sanitizeLlmOutput('"Tôi có một con chó."')).toBe('Tôi có một con chó.');
    expect(sanitizeLlmOutput('«Bonjour\n le monde»')).toBe('Bonjour le monde');
    expect(sanitizeLlmOutput('một câu\ndài')).toBe('một câu dài');
  });
});

// ---------------------------------------------------------------------------
// Fallback wrapper (AC-LLM-7/8)
// ---------------------------------------------------------------------------
class ScriptedBergamot implements MtEngine {
  calls: Array<{ text: string; from: string; to: string }> = [];
  loadCalls: string[] = [];
  disposed = 0;

  async loadPair(pair: string): Promise<void> {
    this.loadCalls.push(pair);
  }
  async translate(text: string, from: string, to: string): Promise<string> {
    this.calls.push({ text, from, to });
    return `${from}>${to}:${text}`;
  }
  dispose(): void {
    this.disposed += 1;
  }
}

describe('FallbackMtEngine (AC-LLM-7/8: visible LLM -> Bergamot fallback)', () => {
  it('loadPair failure: fires onFallback once with the reason and retries on Bergamot', async () => {
    const primary = {
      loadPair: async () => {
        throw new Error('WebGPU adapter request failed');
      },
      translate: async () => 'never',
      dispose: () => undefined,
    } as unknown as LlmMtEngine;
    const fallback = new ScriptedBergamot();
    const reasons: string[] = [];
    const wrapper = new FallbackMtEngine({
      primary,
      createFallback: () => fallback,
      onFallback: (reason) => reasons.push(reason),
    });
    await wrapper.loadPair('de->vi');
    expect(reasons).toEqual(['WebGPU adapter request failed']);
    expect(fallback.loadCalls).toEqual(['de->vi']);
    expect(wrapper.isFallbackActive).toBe(true);
    // Subsequent operations go straight to the fallback engine.
    expect(await wrapper.translate('Hallo', 'de', 'vi')).toBe('de>vi:Hallo');
    expect(reasons).toHaveLength(1);
  });

  it('first-translate failure falls back mid-flight and still returns a translation', async () => {
    const primary = new ScriptedLlmRuntime();
    primary.behavior = 'fail';
    const llm = engineWith(primary);
    const fallback = new ScriptedBergamot();
    const reasons: string[] = [];
    const wrapper = new FallbackMtEngine({
      primary: llm,
      createFallback: () => fallback,
      onFallback: (reason) => reasons.push(reason),
    });
    await wrapper.loadPair('de->vi');
    const result = await wrapper.translateWithTimings('Hallo Welt.', 'de', 'vi');
    expect(reasons).toEqual(['GPU device lost']);
    expect(result.text).toBe('en>vi:de>en:Hallo Welt.');
  });

  it('fallback Bergamot keeps the #43 English-pivot behavior (two legs, AC-LLM-8)', async () => {
    const primary = {
      loadPair: async () => undefined,
      translate: async () => 'never',
      translateWithTimings: async () => {
        throw new Error('corrupt weights');
      },
      dispose: () => undefined,
    } as unknown as LlmMtEngine;
    const fallback = new ScriptedBergamot();
    const wrapper = new FallbackMtEngine({
      primary,
      createFallback: () => fallback,
      onFallback: () => undefined,
    });
    const result = await wrapper.translateWithTimings('Ein Satz.', 'de', 'vi');
    // pivotPath(de, vi) = [de, en, vi] — exactly the #43 behavior.
    expect(fallback.calls.map((c) => `${c.from}->${c.to}`)).toEqual(['de->en', 'en->vi']);
    expect(result.passes.map((p) => `${p.from}->${p.to}`)).toEqual(['de->en', 'en->vi']);
  });

  it('a failure ON the fallback engine flips back to the primary; when BOTH fail the ROOT-cause primary retry error propagates (no infinite retry loop, #65)', async () => {
    const primary = {
      loadPair: async () => {
        throw new Error('primary down');
      },
      translate: async () => 'never',
      dispose: () => undefined,
    } as unknown as LlmMtEngine;
    const fallback = new ScriptedBergamot();
    fallback.loadPair = async () => {
      throw new Error('bergamot down too');
    };
    const disposes = vi.fn();
    fallback.dispose = disposes;
    const wrapper = new FallbackMtEngine({
      primary,
      createFallback: () => fallback,
      onFallback: () => undefined,
    });
    // Issue #65 rework: the failed fallback is torn down, the op is retried on
    // the primary ONCE, and the retry's error (the root cause) propagates —
    // bounded, no loop, no stranded session.
    await expect(wrapper.loadPair('de->vi')).rejects.toThrow('primary down');
    expect(wrapper.isFallbackActive).toBe(false);
    expect(disposes).toHaveBeenCalled(); // no leaked failed fallback
  });

  it('#65: a TRANSIENT fallback-engine failure recovers — flip back to the primary, retry once, onPrimaryActive fires', async () => {
    let primaryFailures = 0;
    const primary = {
      loadPair: async () => undefined,
      translate: async (text: string) => {
        primaryFailures += 1;
        if (primaryFailures === 1) throw new Error('transient primary hiccup');
        return `primary:${text}`;
      },
      dispose: () => undefined,
    } as unknown as LlmMtEngine;
    let fallbackFailures = 0;
    const fallback = new ScriptedBergamot();
    const originalTranslate = fallback.translate.bind(fallback);
    fallback.translate = async (text: string, from: string, to: string) => {
      fallbackFailures += 1;
      if (fallbackFailures === 1) throw new Error('fallback hiccup');
      return originalTranslate(text, from, to);
    };
    const reasons: string[] = [];
    const primaryActives: number[] = [];
    const wrapper = new FallbackMtEngine({
      primary,
      createFallback: () => fallback,
      onFallback: (reason) => reasons.push(reason),
      onPrimaryActive: () => primaryActives.push(1),
    });
    // The FIRST call: primary hiccups -> fallback engaged (announced once) ->
    // the fallback hiccups too -> flip back to the primary -> RETRY succeeds.
    expect(await wrapper.translate('Hallo', 'de', 'vi')).toBe('primary:Hallo');
    expect(reasons).toEqual(['transient primary hiccup']);
    expect(primaryActives).toHaveLength(1); // recovery surfaced to the indicator
    expect(wrapper.isFallbackActive).toBe(false);
    // The session is NOT stranded: the next call goes straight to the primary.
    expect(await wrapper.translate('Welt', 'de', 'vi')).toBe('primary:Welt');
    expect(primaryActives).toHaveLength(1); // edge-triggered, no spam
  });

  it('#65: the first primary settle fires onPrimaryActive exactly once (stale-fallback-label correction)', async () => {
    const primary = {
      loadPair: async () => undefined,
      translate: async (text: string) => `primary:${text}`,
      dispose: () => undefined,
    } as unknown as LlmMtEngine;
    const fallback = new ScriptedBergamot();
    const primaryActives: number[] = [];
    const wrapper = new FallbackMtEngine({
      primary,
      createFallback: () => fallback,
      onFallback: () => undefined,
      onPrimaryActive: () => primaryActives.push(1),
    });
    await wrapper.loadPair('de->vi');
    await wrapper.translate('Hallo', 'de', 'vi');
    expect(await wrapper.translate('Welt', 'de', 'vi')).toBe('primary:Welt');
    expect(fallback.loadCalls).toEqual([]); // healthy session: fallback never booted (AC-LLM-6)
    expect(primaryActives).toHaveLength(1);
  });

  it('#65: a fallback BUILDER failure stays on the primary and surfaces the ORIGINAL error', async () => {
    const primary = {
      loadPair: async () => {
        throw new Error('pack llm-qwen3-4b-q4 is not installed');
      },
      translate: async () => 'never',
      dispose: () => undefined,
    } as unknown as LlmMtEngine;
    const wrapper = new FallbackMtEngine({
      primary,
      createFallback: () => {
        throw new Error('bergamot worker boot failed');
      },
      onFallback: () => undefined,
    });
    await expect(wrapper.loadPair('de->vi')).rejects.toThrow('pack llm-qwen3-4b-q4 is not installed');
    expect(wrapper.isFallbackActive).toBe(false);
  });

  it('dispose tears down BOTH engines (no leaked worker)', async () => {
    const primaryDispose = vi.fn();
    const primary = {
      loadPair: async () => undefined,
      translate: async () => {
        throw new Error('primary down');
      },
      dispose: primaryDispose,
    } as unknown as LlmMtEngine;
    const fallback = new ScriptedBergamot();
    const wrapper = new FallbackMtEngine({
      primary,
      createFallback: () => fallback,
      onFallback: () => undefined,
    });
    await wrapper.translate('a', 'de', 'vi'); // triggers the fallback
    wrapper.dispose();
    expect(primaryDispose).toHaveBeenCalled();
    expect(fallback.disposed).toBe(1);
  });
});
