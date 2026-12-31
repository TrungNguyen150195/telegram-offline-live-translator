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
import { FallbackMtEngine } from '../mt/llm/llmFallback';
import { NativeMtEngine } from '../mt/native/nativeEngine';
import { LlmMtEngine } from '../mt/llm/llmEngine';
import { createWllamaLlmRuntime } from '../mt/llm/wllamaRuntime';
import type { LlmRuntimeFactory } from '../mt/llm/runtime';
import { isLlmPair } from '../models/packIds';
import type { ModelStore } from '../models/store';
import { parsePair } from '../shared/languages';
import { defaultRuntimeAssets, type EngineMode, type LlmEngineKind, type RuntimeAssets } from './selection';
import { assetUrl } from '../shared/assetUrl';
import type { MtWorkerLike } from '../mt/real';

/** UI label per LLM engine kind (#44 AC-LLM-5/13). */
export const LLM_ENGINE_LABELS: Record<LlmEngineKind, string> = {
  native: 'Apple · Native',
  'llm-webgpu': 'LLM · WebGPU',
  'llm-cpu': 'LLM · CPU',
};

export interface EngineContextOptions {
  mode: EngineMode;
  store: ModelStore;
  /** Called for real-engine failures (missing runtime, corrupt pack, worker error). */
  onEngineError?: (message: string) => void;
  /**
   * #44: when set to an LLM kind, de<->vi pairs use the direct LLM engine
   * (from selectEngineMode's mtEngine) with a visible Bergamot fallback;
   * en pairs keep Bergamot. Absent = Bergamot for everything (unchanged).
   */
  mtEngineKind?: LlmEngineKind;
  /** #44: fires when the ACTIVE MT engine label changes (LLM kind, fallback). */
  onMtEngineChange?: (label: string) => void;
  /** Injectable worker factories + asset urls (tests); defaults use Vite/assetUrl. */
  createAsrWorker?: AsrWorkerFactory;
  createMtWorker?: MtWorkerFactory;
  runtime?: RuntimeAssets;
  /** #44 test seam: injectable LLM runtime factory (scripted runtime in tests). */
  createLlmRuntime?: LlmRuntimeFactory;
}

export interface EngineContext {
  readonly mode: EngineMode;
  /**
   * #44: the MT engine kind this context was built with (undefined =
   * Bergamot-only). hotSwitchPair rebuilds when this differs from the new
   * pair's selection (D1 fix).
   */
  readonly mtEngineKind?: LlmEngineKind;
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

  // ---------------------------------------------------------------------------
  // Issue #44: LLM MT path (de<->vi direct single-pass) with a lazily-created
  // Bergamot fallback; en pairs keep Bergamot exactly as before.
  // ---------------------------------------------------------------------------
  const mtEngineKind = opts.mtEngineKind;
  const createBergamot = (): BergamotMtEngine =>
    new BergamotMtEngine({
      createWorker:
        opts.createMtWorker ??
        (() => new Worker(assetUrl('bergamot/bergamot-worker.js')) as unknown as MtWorkerLike),
      glueUrl: assetUrl('wasm/bergamot-translator-worker.js'),
      wasmUrl: runtime.bergamotWasm,
      loadPackBytes: (packId) => opts.store.load(packId),
    });

  let llmFallbackEngine: FallbackMtEngine | null = null;
  let bergamotEngine: BergamotMtEngine | null = null;
  /** Which routing the last getMt() call used (drives worker disposal on switch). */
  let lastMtRoute: 'llm' | 'bergamot' | null = null;

  const createLlmRuntimeEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: new LlmMtEngine({
        createRuntime:
          opts.createLlmRuntime ??
          (() =>
            createWllamaLlmRuntime({ gpuLayers: -1 })),
        loadPackBytes: (packId) => opts.store.load(packId),
        loadPackFile: (packId) => opts.store.loadFile(packId),
      }),
      createFallback: () => createBergamot(),
      onFallback: (reason) => {
        opts.onMtEngineChange?.('Bergamot');
        opts.onEngineError?.(
          `LLM translation unavailable (${reason}) — switched to Bergamot.`,
        );
      },
    });

  // Issue #44 device QA: the LLM engine is PRIMARY for de<->vi (context-aware,
  // natural translations); the native system engine is the first fallback, then
  // the bare Bergamot path below.
  const createNativeEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: new NativeMtEngine(),
      createFallback: () => createLlmRuntimeEngine(),
      onFallback: (reason) => {
        opts.onEngineError?.(`Native translation unavailable (${reason}) — falling back.`);
      },
    });

  const createLlmFirstEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: createLlmRuntimeEngine(),
      createFallback: () => createNativeEngine(),
      onFallback: (reason) => {
        opts.onEngineError?.(`LLM primary unavailable (${reason}) — falling back to the native engine.`);
      },
    });

  if (!mtEngineKind) {
    // Bergamot-only session (en pairs, or de<->vi with the LLM path disabled):
    // unchanged #43 behavior — one shared worker, eager boot.
    bergamotEngine = createBergamot();
    lastMtRoute = 'bergamot';
  }

  return {
    mode: 'real',
    mtEngineKind,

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
      // orchestrator produced degenerate en->en hops. The LLM engine reports
      // its own single direct pass via the translateWithTimings override.
      if (mtEngineKind && isLlmPair(pair)) {
        // Free the Bergamot worker when it was never needed (AC edge case:
        // hot pair switch back to de<->vi must not leak a Bergamot worker —
        // but keep it when it is the ACTIVE fallback engine).
        if (bergamotEngine && llmFallbackEngine?.isFallbackActive !== true) {
          bergamotEngine.dispose();
          bergamotEngine = null;
        }
        if (!llmFallbackEngine) llmFallbackEngine = createLlmFirstEngine();
        lastMtRoute = 'llm';
        await llmFallbackEngine.loadPair(pair);
        return llmFallbackEngine;
      }
      // en pair (or Bergamot fallback routing): drop the LLM runtime so its
      // weights/worker cannot leak across a hot pair switch (AC edge case).
      if (lastMtRoute === 'llm' && llmFallbackEngine) {
        llmFallbackEngine.dispose();
        llmFallbackEngine = null;
        lastMtRoute = null;
      }
      if (!bergamotEngine) bergamotEngine = createBergamot();
      lastMtRoute = 'bergamot';
      await bergamotEngine.loadPair(pair);
      return bergamotEngine;
    },

    dispose() {
      asrEngine?.dispose();
      asrEngine = null;
      llmFallbackEngine?.dispose();
      llmFallbackEngine = null;
      bergamotEngine?.dispose();
      bergamotEngine = null;
      lastMtRoute = null;
    },
  };
}
