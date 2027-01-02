/**
 * Engine context: the concrete AsrEngine/MtEngine factory set used by a
 * session, selected once per session start (real WASM engines when the
 * packs + runtimes are available, mocks otherwise — see selection.ts).
 *
 * The context owns the shared Bergamot worker (one runtime, many directions)
 * and disposes the previous ASR worker when the pair switches (AC-8).
 */
import type { Lang, LangPair } from '../shared/types';
import type { AsrCallbacks, AsrEngine } from '../asr/engine';
import { MockAsrEngine } from '../asr/engine';
import { RealAsrEngine, createTinyAsrWorker, type AsrWorkerFactory, type AsrWorkerLike, type RealPendingChunk } from '../asr/real';
import { type MtEngine } from '../mt/translator';
import { BergamotMtEngine, type MtWorkerFactory } from '../mt/real';
import { MockMtEngine } from '../mt/mock';
import { FallbackMtEngine } from '../mt/llm/llmFallback';
import { NativeMtEngine } from '../mt/native/nativeEngine';
import { LlmMtEngine } from '../mt/llm/llmEngine';
import { createWllamaLlmRuntime } from '../mt/llm/wllamaRuntime';
import { createNativeLlamaRuntime } from '../mt/llm/nativeLlama';
import { deleteNativeModel, getNativeModelHandle } from '../models/nativePersist';
import type { LlmModelHandle, LlmRuntimeFactory } from '../mt/llm/runtime';
import { isLlmPair, LLM_MT_PACK_ID_4B, resolveLlmMtPackId } from '../models/packIds';
import type { ModelStore } from '../models/store';
import { parsePair } from '../shared/languages';
import { defaultRuntimeAssets, type EngineMode, type LlmEngineKind, type RuntimeAssets } from './selection';
import { assetUrl } from '../shared/assetUrl';
import type { MtWorkerLike } from '../mt/real';

/** UI label per LLM engine kind (#44 AC-LLM-5/13; #49 adds 'llm-native'). */
export const LLM_ENGINE_LABELS: Record<LlmEngineKind, string> = {
  'llm-native': 'LLM · Native',
  native: 'Apple · Native',
  'llm-webgpu': 'LLM · WebGPU',
  'llm-cpu': 'LLM · CPU',
};

/** AC-57-3f: short human label for the ACTIVE LLM model pack. */
export function llmModelLabel(packId: string): string {
  return packId === LLM_MT_PACK_ID_4B ? 'Qwen3 4B' : 'Qwen3 1.7B';
}

/**
 * AC-57-3f: the badge label EXTENDED to a model-level indicator — LLM engine
 * kinds report which model pack is active (the #44 engine-indicator pattern,
 * one level deeper). The model-agnostic Apple bridge keeps its bare label,
 * and the FALLBACK labels (onMtEngineChange fires with these exact strings,
 * e.g. 'Bergamot') stay byte-identical.
 */
export function llmEngineLabel(kind: LlmEngineKind): string {
  const base = LLM_ENGINE_LABELS[kind];
  if (kind === 'native') return base;
  return `${base} · ${llmModelLabel(resolveLlmMtPackId())}`;
}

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
  /**
   * Issue #73: whether the LLM MT path is enabled (the llm-mt.v1 flag, as
   * resolved by the App's llmMtForPair). When FALSE, a 'native' selection
   * routes to the Apple-direct chain and the LLM runtimes are NEVER booted
   * (the selector only returns 'native' without an LLM kind when the LLM
   * path is off or its pack is unusable); when true/undefined the #67
   * LLM-first chain applies unchanged.
   */
  llmMtEnabled?: boolean;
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

  /**
   * #75 rework 1: ONE PERSISTENT tinyasr worker per source language, reused
   * across silent rollovers. The measured device failure (AC-RO-17 run 2):
   * every worker-create/WASM-instantiate/terminate cycle leaks until ~14
   * swaps make every new init hang (WebKit does not reclaim the WASM heap /
   * thread deterministically). Re-initing the model INSIDE the same worker
   * (the load message is a no-op once loaded; the session handoff reset
   * flushes the open segment) eliminates the leak class entirely. The map
   * is per-LANGUAGE because the model pack differs per language.
   */
  const persistentAsrWorkers = new Map<Lang, AsrWorkerLike>();

  // ---------------------------------------------------------------------------
  // Issue #44: LLM MT path (de<->vi direct single-pass) with a lazily-created
  // Bergamot fallback; en pairs keep Bergamot exactly as before.
  // ---------------------------------------------------------------------------
  const mtEngineKind = opts.mtEngineKind;
  // Issue #57 (AC-57-3): the LLM pack id is RESOLVED once per context build
  // (deviceMemory RAM threshold + rollout gate + override); every LLM tier
  // (native, WebGPU, CPU) and the Bergamot fallback chain use the SAME pack.
  const llmPackId = resolveLlmMtPackId();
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
        packId: llmPackId,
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

  // Issue #65 device QA: the LLM engine is PRIMARY for de<->vi (context-aware,
  // natural translations); the native system engine is the first fallback, then
  // the bare Bergamot path below.
  const createNativeEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: new NativeMtEngine(),
      createFallback: () => createLlmRuntimeEngine(),
      onFallback: (reason) => {
        opts.onEngineError?.(`Native translation unavailable (${reason}) — falling back.`);
      },
      // Issue #65: the Apple bridge SERVING an op is the truth about the
      // active engine — correct any stale fallback label (the badge showed
      // 'Bergamot' from an inner hop that failed while the Apple bridge
      // translated). Also corrects a recovery after the fallback died.
      onPrimaryActive: () => {
        opts.onMtEngineChange?.(LLM_ENGINE_LABELS.native);
      },
    });

  const createLlmFirstEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: createLlmRuntimeEngine(),
      createFallback: () => createNativeEngine(),
      onFallback: (reason) => {
        // Issue #65: the native tier ENGAGING is announced with its real label
        // (the inner LLM->Bergamot hop may have already emitted a stale
        // 'Bergamot' indicator that its failed Bergamot fallback never made
        // true); createNativeEngine's onPrimaryActive re-confirms it once the
        // Apple bridge actually settles an operation.
        opts.onMtEngineChange?.(LLM_ENGINE_LABELS.native);
        opts.onEngineError?.(`LLM primary unavailable (${reason}) — falling back to the native engine.`);
      },
    });

  // ---------------------------------------------------------------------------
  // Issue #49: native llama.cpp chain for de<->vi (mtEngineKind 'llm-native',
  // OQ-1): native llama.cpp (mmap'd sandbox file) -> Apple Translation bridge
  // (demoted, still working) -> wllama WebGPU -> wllama CPU -> Bergamot.
  // Each tier engages only when its dependency is available and every switch
  // is visible (onFallback + indicator).
  // ---------------------------------------------------------------------------
  const nativeLlmKind = mtEngineKind === 'llm-native';

  /** Expected GGUF sha256 from the pack meta (integrity checks + persist). */
  const nativeMetaSha = async (): Promise<string | undefined> => (await opts.store.getMeta(llmPackId))?.sha256;

  /**
   * AC-NLM-2: path reference for the persisted native GGUF (NO bytes over the
   * bridge on load). Undefined when the native file is missing/corrupt — the
   * engine then falls to the bytes path (one-time persist recovery).
   */
  const loadNativeModelHandle = async (packId: string): Promise<LlmModelHandle | undefined> => {
    const sha = (await opts.store.getMeta(packId))?.sha256;
    return sha ? getNativeModelHandle(packId, sha) : undefined;
  };

  /**
   * AC-NLM-8: when the web cache entry is evicted as corrupt, the native
   * sandbox file for that pack is deleted too (no orphaned ~460 MB file).
   */
  const loadPackBytesWithNativeEviction = async (packId: string): Promise<Uint8Array | undefined> => {
    try {
      return await opts.store.load(packId);
    } catch (err) {
      await deleteNativeModel(packId);
      throw err;
    }
  };
  const loadPackFileWithNativeEviction = async (packId: string): Promise<File | undefined> => {
    try {
      return await opts.store.loadFile(packId);
    } catch (err) {
      await deleteNativeModel(packId);
      throw err;
    }
  };

  // ---------------------------------------------------------------------------
  // Issue #73: the flag-off Apple-direct chain. When the selector picked the
  // Apple bridge for a de<->vi pair (mtEngineKind 'native' — the pivot legs
  // were not both cached and/or the LLM path is off), the LLM runtimes must
  // NEVER boot: Apple primary -> Bergamot fallback (the fallback can only
  // serve when the legs happen to be cached, e.g. the #49 flag-on demotion).
  // Same #67 wrapper semantics: visible fallback, #65 honest badge recovery.
  // ---------------------------------------------------------------------------
  const createAppleDirectEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: new NativeMtEngine(),
      createFallback: () => createBergamot(),
      onFallback: (reason) => {
        opts.onMtEngineChange?.('Bergamot');
        opts.onEngineError?.(`Apple bridge unavailable (${reason}) — switched to Bergamot.`);
      },
      // Issue #65: the Apple bridge SERVING an op is the truth about the
      // active engine — correct any stale fallback label.
      onPrimaryActive: () => {
        opts.onMtEngineChange?.(LLM_ENGINE_LABELS.native);
      },
    });

  /** Tier 3: wllama WebGPU (same runtime as today's 'llm-webgpu' flavor). */
  const createWllamaWebEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: new LlmMtEngine({
        packId: llmPackId,
        createRuntime:
          opts.createLlmRuntime ??
          (() =>
            createWllamaLlmRuntime({ gpuLayers: -1 })),
        loadPackBytes: loadPackBytesWithNativeEviction,
        loadPackFile: loadPackFileWithNativeEviction,
      }),
      createFallback: () => createWllamaCpuEngine(),
      onFallback: (reason) => {
        opts.onMtEngineChange?.(LLM_ENGINE_LABELS['llm-cpu']);
        opts.onEngineError?.(`LLM WebGPU runtime unavailable (${reason}) — falling back to the CPU runtime.`);
      },
      onPrimaryActive: () => {
        opts.onMtEngineChange?.(llmEngineLabel('llm-webgpu'));
      },
    });

  /** Tier 4: wllama CPU -> Tier 5: Bergamot (unchanged AC-LLM-7/8 semantics). */
  const createWllamaCpuEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: new LlmMtEngine({
        packId: llmPackId,
        createRuntime:
          opts.createLlmRuntime ??
          (() =>
            createWllamaLlmRuntime({ gpuLayers: 0 })),
        loadPackBytes: loadPackBytesWithNativeEviction,
        loadPackFile: loadPackFileWithNativeEviction,
      }),
      createFallback: () => createBergamot(),
      onFallback: (reason) => {
        opts.onMtEngineChange?.('Bergamot');
        opts.onEngineError?.(
          `LLM translation unavailable (${reason}) — switched to Bergamot.`,
        );
      },
      onPrimaryActive: () => {
        opts.onMtEngineChange?.(llmEngineLabel('llm-cpu'));
      },
    });

  /** Tier 2: the Apple system bridge (#44 Option A), demoted but intact. */
  const createAppleTierEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: new NativeMtEngine(),
      createFallback: () => createWllamaWebEngine(),
      onFallback: (reason) => {
        opts.onMtEngineChange?.(LLM_ENGINE_LABELS['llm-webgpu']);
        opts.onEngineError?.(`Apple bridge unavailable (${reason}) — falling back to the wllama runtime.`);
      },
      // Issue #65: the Apple bridge serving an op is the truth — correct a
      // stale wllama/LLM label (issue #65 badge fix, same as createNativeEngine).
      onPrimaryActive: () => {
        opts.onMtEngineChange?.(LLM_ENGINE_LABELS.native);
      },
    });

  /** Tier 1: the native llama.cpp plugin (mmap'd weights, off-thread). */
  const createLlamaNativeEngine = (): FallbackMtEngine =>
    new FallbackMtEngine({
      primary: new LlmMtEngine({
        packId: llmPackId,
        createRuntime:
          opts.createLlmRuntime ??
          (async () =>
            createNativeLlamaRuntime({
              packId: llmPackId,
              expectedSha256: await nativeMetaSha(),
            })),
        loadPackBytes: loadPackBytesWithNativeEviction,
        loadPackFile: loadPackFileWithNativeEviction,
        loadPackHandle: loadNativeModelHandle,
      }),
      createFallback: () => createAppleTierEngine(),
      onFallback: (reason) => {
        opts.onMtEngineChange?.(LLM_ENGINE_LABELS.native);
        opts.onEngineError?.(`Native LLM translation unavailable (${reason}) — falling back to the Apple bridge.`);
      },
      onPrimaryActive: () => {
        opts.onMtEngineChange?.(llmEngineLabel('llm-native'));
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
      // Dispose the previous ASR engine (hot language switch / rollover, AC-8
      // + #69): in the persistent-worker mode below the dispose DETACHES from
      // the shared worker (never terminates it — the #75 rework-1 leak).
      asrEngine?.dispose();
      const source = parsePair(pair).from;
      // #75 rework 1: drain the previous engine's never-delivered pending
      // queue so the swap is lossless even when the previous engine was
      // never ready (hung init) — the replacement flushes it once ready.
      const previous = asrEngine as { takePendingQueue?: () => RealPendingChunk[] } | null;
      const inheritedPending = typeof previous?.takePendingQueue === 'function' ? previous.takePendingQueue() : [];
      let worker = persistentAsrWorkers.get(source);
      if (!worker) {
        worker = (opts.createAsrWorker ?? createTinyAsrWorker)();
        persistentAsrWorkers.set(source, worker);
      }
      const engine = new RealAsrEngine(source, callbacks, {
        createWorker: () => worker as AsrWorkerLike,
        wasmUrl: runtime.tinyasrWasm,
        loadPackBytes: async () => {
          const container = await opts.store.load(`tinyasr-${source}`);
          if (!container) {
            throw new Error(`ASR model pack 'tinyasr-${source}' is not installed`);
          }
          return container;
        },
        onError: opts.onEngineError,
        // #75 rework 1: DETACH on dispose — the persistent worker (and its
        // loaded WASM model) is reused by the next engine; the session
        // handoff reset flushes the open segment so no audio is abandoned.
        disposeMode: 'detach',
        inheritedPending,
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
        if (!llmFallbackEngine) {
          llmFallbackEngine = nativeLlmKind
            ? createLlamaNativeEngine()
            : // Issue #73: with the LLM flag OFF, a 'native' selection means
              // the selector explicitly chose the Apple bridge — never boot
              // the LLM runtime chain for it.
              mtEngineKind === 'native' && opts.llmMtEnabled === false
              ? createAppleDirectEngine()
              : createLlmFirstEngine();
        }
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
      // #75 rework 1: teardown the PERSISTENT ASR workers with the context
      // (session end / pair-switch context rebuild).
      for (const worker of persistentAsrWorkers.values()) worker.terminate();
      persistentAsrWorkers.clear();
      llmFallbackEngine?.dispose();
      llmFallbackEngine = null;
      bergamotEngine?.dispose();
      bergamotEngine = null;
      lastMtRoute = null;
    },
  };
}
