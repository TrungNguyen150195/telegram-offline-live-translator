// MT failures must be visible, never silent (incident: hung bergamot init
// handshake produced captions without translations and zero errors).
// Covers (a) the pipeline timeout guard surfacing hangs, (b) engine errors
// reaching the onTranslationError callback, (c) success paths staying clean.
import { describe, expect, it } from 'vitest';
import { AsrPipeline, MT_TIMEOUT_MS } from '../src/asr/pipeline';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import { LatencyRecorder } from '../src/shared/latency';
import type { MtEngine } from '../src/mt/translator';
import type { Lang } from '../src/shared/types';

class ScriptedAsr implements AsrEngine {
  cb!: AsrCallbacks;
  constructor(public readonly language: Lang = 'de') {}
  feed(): void {}
  async reset(): Promise<void> {}
  dispose(): void {}
}

const flush = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function makePipeline(getMt: () => Promise<MtEngine>, mtTimeoutMs?: number) {
  let asr!: ScriptedAsr;
  const errors: string[] = [];
  const pipeline = new AsrPipeline({
    getAsrEngine: (_pair, _gen, cb) => {
      asr = new ScriptedAsr();
      asr.cb = cb;
      return asr;
    },
    getMtEngine: getMt,
    latency: new LatencyRecorder(() => 0),
    onState: () => {},
    onTranslationError: (m) => errors.push(m),
    mtTimeoutMs,
  });
  return { pipeline, emitFinal: () => asr.cb.onFinal('seg-1', 'Hallo Welt', 0, 10), errors };
}

describe('MT error visibility + timeout guard (no silent hangs)', () => {
  it('exports a generous default timeout (30s)', () => {
    expect(MT_TIMEOUT_MS).toBe(30_000);
  });

  it('a hung MT (never-resolving getMtEngine) surfaces a visible, actionable error', async () => {
    const { pipeline, emitFinal, errors } = makePipeline(
      () => new Promise<MtEngine>(() => {/* never resolves — the incident */}),
      20, // short guard for the test
    );
    await pipeline.start();
    emitFinal();
    await flush(50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/did not complete within/i);
  });

  it('a hung translate() call is surfaced by the timeout guard', async () => {
    const hangingMt: MtEngine = {
      loadPair: async () => {},
      translate: () => new Promise<string>(() => undefined),
    };
    const { pipeline, emitFinal, errors } = makePipeline(async () => hangingMt, 20);
    await pipeline.start();
    emitFinal();
    await flush(50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/did not complete/i);
  });

  it('engine errors (e.g. missing pack) reach onTranslationError', async () => {
    const failingMt: MtEngine = {
      loadPair: async () => undefined,
      translate: async () => {
        throw new Error("Translation pack 'bergamot-de-en' not installed");
      },
    };
    const { pipeline, emitFinal, errors } = makePipeline(async () => failingMt);
    await pipeline.start();
    emitFinal();
    await flush(20);
    expect(errors).toEqual(["Translation pack 'bergamot-de-en' not installed"]);
  });

  it('successful translation raises no error (no false positives)', async () => {
    const okMt: MtEngine = {
      loadPair: async () => {},
      translate: async (text, from, to) => `${from}>${to}:${text}`,
    };
    const { pipeline, emitFinal, errors } = makePipeline(async () => okMt);
    await pipeline.start();
    emitFinal();
    await flush(20);
    expect(errors).toEqual([]);
  });
});
