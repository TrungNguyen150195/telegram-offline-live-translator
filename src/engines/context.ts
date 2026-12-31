/**
 * Engine context: the concrete AsrEngine/MtEngine factory set used by a
 * session, selected once per session start (real WASM engines when the
 * packs + runtimes are available, mocks otherwise — see selection.ts).
 *
 * The context owns the shared Bergamot worker (one runtime, many directions)
 * and disposes the previous ASR worker when the pair switches (AC-8).
 */
import type { LangPair } from '../shared/types';
import type { AsrCallbacks, AsrEngine } from '../asr/engine';
import { MockAsrEngine } from '../asr/engine';
import { RealAsrEngine, createTinyAsrWorker, type AsrWorkerFactory } from '../asr/real';
import { type MtEngine } from '../mt/translator';
import { BergamotMtEngine, type MtWorkerFactory } from '../mt/real';
import { MockMtEngine } from '../mt/mock';
import type { ModelStore } from '../models/store';
import { parsePair } from '../shared/languages';
import { defaultRuntimeAssets, type EngineMode, type RuntimeAssets } from './selection';
import { assetUrl } from '../shared/assetUrl';
import type { MtWorkerLike } from '../mt/real';

export interface EngineContextOptions {
  mode: EngineMode;
  store: ModelStore;
  /** Called for real-engine failures (missing runtime, corrupt pack, worker error). */
  onEngineError?: (message: string) => void;
  /** Injectable worker factories + asset urls (tests); defaults use Vite/assetUrl. */
  createAsrWorker?: AsrWorkerFactory;
  createMtWorker?: MtWorkerFactory;
  runtime?: RuntimeAssets;
}

export interface EngineContext {
  readonly mode: EngineMode;
  createAsr(pair: LangPair, callbacks: AsrCallbacks): AsrEngine;
  getMt(pair: LangPair): Promise<MtEngine>;
  dispose(): void;
}

export function createEngineContext(opts: EngineContextOptions): EngineContext {
  const runtime = opts.runtime ?? defaultRuntimeAssets();

  if (opts.mode === 'mock') {
    return {
      mode: 'mock',
      createAsr(pair, callbacks) {
        return new MockAsrEngine(parsePair(pair).from, callbacks);
      },
      async getMt() {
        // Raw engine: the pipeline orchestrates the pivot itself
        // (translateWithTimings walks pivotPath per hop). Wrapping engines
        // that are already pivot-aware caused nested double-pivot paths.
        return new MockMtEngine();
      },
      dispose() {
        /* mocks hold no resources */
      },
    };
  }

  let asrEngine: AsrEngine | null = null;
  const mt = new BergamotMtEngine({
    createWorker:
      opts.createMtWorker ??
      (() => new Worker(assetUrl('bergamot/bergamot-worker.js')) as unknown as MtWorkerLike),
    glueUrl: assetUrl('wasm/bergamot-translator-worker.js'),
    wasmUrl: runtime.bergamotWasm,
    loadPackBytes: (packId) => opts.store.load(packId),
  });

  return {
    mode: 'real',

    createAsr(pair, callbacks): AsrEngine {
      // Dispose the previous ASR worker (hot language switch, AC-8).
      asrEngine?.dispose();
      const source = parsePair(pair).from;
      const engine = new RealAsrEngine(source, callbacks, {
        createWorker: opts.createAsrWorker ?? createTinyAsrWorker,
        wasmUrl: runtime.tinyasrWasm,
        loadPackBytes: async () => {
          const container = await opts.store.load(`tinyasr-${source}`);
          if (!container) {
            throw new Error(`ASR model pack 'tinyasr-${source}' is not installed`);
          }
          return container;
        },
        onError: opts.onEngineError,
      });
      asrEngine = engine;
      return engine;
    },

    async getMt(pair: LangPair): Promise<MtEngine> {
      // Raw engine (single-pass translate); the pipeline orchestrates the
      // pivot via translateWithTimings. Never hand out a pivot-aware wrapper
      // here: the pipeline walks pivotPath per hop and a nested pivot
      // orchestrator produced degenerate en->en hops.
      await mt.loadPair(pair);
      return mt;
    },

    dispose() {
      asrEngine?.dispose();
      asrEngine = null;
      mt.dispose();
    },
  };
}
