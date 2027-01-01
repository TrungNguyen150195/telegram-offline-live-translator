/**
 * Engine selection (issue #2): real WASM engines whenever the model packs are
 * cached/installed and the WASM runtimes are present — including demo mode
 * (a plain browser without Telegram initData), which is exactly how real
 * engines get verified. Mocks are the fallback, not a mode lock.
 *
 * Selection is deliberately conservative: ANY doubt (pack missing or corrupt,
 * runtime asset missing or unreachable) falls back to the mock engines, and
 * the session still starts. The UI badge shows which mode is active.
 */
import type { LangPair } from '../shared/types';
import type { ModelStore } from '../models/store';
import { isLlmPair, requiredPackIds, requiredPackIdsForLlm, requiredLlmMtPackId } from '../models/packIds';
import { parsePair } from '../shared/languages';
import { assetUrl } from '../shared/assetUrl';
import { nativeBridgeSupported } from '../mt/native/nativeEngine';
import { nativeLlmPackAvailable } from '../models/nativePersist';
import { nativeLlamaSupported } from '../mt/llm/nativeLlama';

export type EngineMode = 'real' | 'mock';

/**
 * Which real MT engine a selection picked. 'bergamot' is the default (and is
 * NOT set on SelectionResult — existing selections are unchanged); the LLM
 * kinds are only ever selected for de<->vi pairs (#44). Issue #49 adds
 * 'llm-native': the embedded llama.cpp Capacitor plugin ("LLM · Native").
 */
export type LlmEngineKind = 'llm-native' | 'llm-webgpu' | 'llm-cpu' | 'native';

/** Same-origin LLM runtime assets (public/llm/wasm, fetched by fetch:models). */
export function defaultLlmRuntimeAssetUrls(): string[] {
  return [assetUrl('llm/wasm/wllama.wasm'), assetUrl('llm/wasm/wllama-compat.wasm')];
}

/**
 * WebGPU probe (#44 AC-LLM-5): navigator.gpu present AND a real adapter can
 * be requested (an adapter request failing/returning null = probe failed).
 */
export const webGpuProbe: RuntimeProbe = async () => {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter: () => Promise<unknown> } }).gpu;
    if (!gpu) return false;
    return (await gpu.requestAdapter()) !== null;
  } catch {
    return false;
  }
};

/**
 * HEADs the LLM runtime WASM assets once and memoizes successes (same
 * semantics as httpRuntimeProbe — later offline moments keep the engine).
 */
export function httpLlmRuntimeProbe(fetchFn: typeof fetch = fetch): RuntimeProbe {
  const ok = new Set<string>();
  return async () => {
    for (const url of defaultLlmRuntimeAssetUrls()) {
      if (ok.has(url)) continue;
      try {
        const res = await fetchFn(url, { method: 'HEAD' });
        if (!res.ok) return false;
        ok.add(url);
      } catch {
        return false;
      }
    }
    return true;
  };
}

export interface RuntimeAssets {
  /** tinyasr single-thread WASM runtime (same-origin static asset). */
  tinyasrWasm: string;
  /** bergamot-translator WASM binary (same-origin static asset). */
  bergamotWasm: string;
}

/** Same-origin runtime asset URLs (public/wasm, populated by `npm run fetch:models`). */
export function defaultRuntimeAssets(): RuntimeAssets {
  return {
    tinyasrWasm: assetUrl('wasm/tinyasr.wasm'),
    bergamotWasm: assetUrl('wasm/bergamot-translator-worker.wasm'),
  };
}

export type RuntimeProbe = () => Promise<boolean>;

/**
 * Runtime probe that HEADs the WASM assets once and memoizes successes: once
 * the runtimes have been seen in this app session, later offline moments keep
 * real engines (the binaries are already loaded in the workers).
 */
export function httpRuntimeProbe(fetchFn: typeof fetch = fetch): RuntimeProbe {
  const ok = new Set<string>();
  return async () => {
    const assets = defaultRuntimeAssets();
    for (const url of [assets.tinyasrWasm, assets.bergamotWasm]) {
      if (ok.has(url)) continue;
      try {
        const res = await fetchFn(url, { method: 'HEAD' });
        if (!res.ok) return false;
        ok.add(url);
      } catch {
        return false;
      }
    }
    return true;
  };
}

export interface SelectionResult {
  mode: EngineMode;
  /** Required packs that are not installed (empty in 'real' mode). */
  missingPacks: string[];
  /**
   * #44: set ONLY when the direct LLM MT path is selected for a de<->vi pair
   * ('llm-webgpu' primary / 'llm-cpu' fallback). Absent otherwise — Bergamot
   * remains the default real engine and mock the fallback.
   */
  mtEngine?: LlmEngineKind;
}

export interface SelectEngineOptions {
  probeRuntime: RuntimeProbe;
  /**
   * #44: prefer the direct LLM engine for de<->vi pairs (feature flag +
   * pair check — App passes llmMtForPair(pair)). en pairs ignore this.
   */
  preferLlm?: boolean;
  /** WebGPU probe (adapter request); defaults to the real navigator probe. */
  probeWebGpu?: RuntimeProbe;
  /** LLM runtime WASM probe; defaults to a HEAD of the same-origin assets. */
  probeLlmRuntime?: RuntimeProbe;
  /** Native (system Translation framework) bridge probe; defaults to the real bridge. */
  probeNative?: RuntimeProbe;
  /**
   * Issue #49: native llama.cpp plugin probe; defaults to the memoized real
   * Capacitor probe (memoized-false on plain web — never retried per session).
   */
  probeLlamaNative?: RuntimeProbe;
}

/**
 * Issue #49 (AC-NLM-9/10, OQ-1): the native llama.cpp tier is checked FIRST.
 * Its dependency is the probed plugin AND model availability — the GGUF
 * either already persisted as the native sandbox file (offline cold start,
 * AC-NLM-6) or is still in the verified web cache (the first engine load
 * performs the one-time persist handoff, AC-NLM-4). The source-language ASR
 * pack is still required; when it is missing we return null so the caller
 * falls into the unchanged LLM-aware consent/download flow.
 */
async function selectNativeLlamaEngine(
  store: ModelStore,
  pair: LangPair,
  opts: SelectEngineOptions,
): Promise<SelectionResult | null> {
  const probeLlamaNative = opts.probeLlamaNative ?? nativeLlamaSupported;
  if (!(await probeLlamaNative())) return null;
  // Issue #57 (AC-57-3): the native tier serves the RESOLVED LLM pack
  // (deviceMemory RAM threshold + rollout gate + override), not a constant.
  const llmPackId = requiredLlmMtPackId();
  if (!(await nativeLlmPackAvailable(store, llmPackId))) return null;
  const asrId = requiredPackIdsForLlm(pair).find((id) => id !== llmPackId);
  try {
    if (!asrId || !(await store.load(asrId))) return null; // ASR gap -> consent flow
  } catch {
    return null; // corrupt ASR pack -> legacy selection handles it
  }
  return { mode: 'real', missingPacks: [], mtEngine: 'llm-native' };
}

/**
 * LLM selection for a de<->vi pair (#44 AC-LLM-5/6): the required set is
 * tinyasr-<from> + the ONE LLM pack — the two Bergamot pivot legs are NOT
 * required and the Bergamot engine is not booted. When the LLM pack is
 * missing/corrupt or BOTH runtimes fail their probe, this returns null and
 * the caller falls through to the unchanged Bergamot/mock logic
 * (AC-LLM-7 fallback chain: LLM(WebGPU) -> LLM(CPU) -> Bergamot -> mock).
 */
async function selectLlmEngine(
  store: ModelStore,
  pair: LangPair,
  opts: SelectEngineOptions,
): Promise<SelectionResult | null> {
  if (!opts.preferLlm || !isLlmPair(pair)) return null;
  // Issue #49 (AC-NLM-9/10, OQ-1): the embedded native llama.cpp plugin is
  // the FIRST tier — it outranks the Apple system bridge (which stays a
  // working fallback tier below it) and the wllama WASM runtimes.
  const nativeLlama = await selectNativeLlamaEngine(store, pair, opts);
  if (nativeLlama) return nativeLlama;
  // Issue #44 device QA (Option A): the system Translation framework (native
  // bridge) serves the pair with ZERO packs — the demoted second tier.
  const probeNative = opts.probeNative ?? nativeBridgeSupported;
  if (await probeNative()) return { mode: 'real', missingPacks: [], mtEngine: 'native' };
  const missingPacks: string[] = [];
  for (const id of requiredPackIdsForLlm(pair)) {
    try {
      const bytes = await store.load(id);
      if (!bytes) missingPacks.push(id);
    } catch {
      // Corrupt LLM pack -> AC-LLM-7 fallback to Bergamot.
      missingPacks.push(id);
      break;
    }
  }
  if (missingPacks.length > 0) return null;

  const probeWebGpu = opts.probeWebGpu ?? webGpuProbe;
  if (await probeWebGpu()) return { mode: 'real', missingPacks: [], mtEngine: 'llm-webgpu' };
  const probeLlmRuntime = opts.probeLlmRuntime ?? httpLlmRuntimeProbe();
  if (await probeLlmRuntime()) return { mode: 'real', missingPacks: [], mtEngine: 'llm-cpu' };
  // LLM unusable in this session -> Bergamot fallback (checked by the caller).
  return null;
}

/**
 * Engine selection for a pair: purely capability-based. Real WASM engines are
 * selected iff every required pack loads from the (checksum-verified) cache
 * AND the runtime probe passes — regardless of demo mode. A plain browser (no
 * initData, "demo mode") is exactly how real engines get verified, so demo
 * mode must NOT force mocks; mocks remain the fallback whenever packs are
 * missing/corrupt or the runtimes are absent (the session still starts and
 * the UI badge shows which mode is active).
 *
 * #44: for de<->vi pairs (when preferLlm is set and the LLM pack is cached),
 * the direct LLM engine is selected first — WebGPU primary, Wllama CPU when
 * the WebGPU probe fails — with a visible fallback to Bergamot/mock below.
 */
export async function selectEngineMode(
  store: ModelStore,
  pair: LangPair,
  opts: SelectEngineOptions,
): Promise<SelectionResult> {
  const llm = await selectLlmEngine(store, pair, opts);
  if (llm) return llm;

  // ---------------------------------------------------------------------------
  // Issue #73: de<->vi must never hard-fail on the Bergamot pivot legs when a
  // viable PACKLESS engine (the Apple TranslationBridge, zero downloads)
  // exists. With the LLM path off (or the LLM pack unavailable), the pivot
  // legs are OPTIONAL (#67 skip semantics): used when BOTH are cached,
  // skipped — no download attempt, no error — otherwise, with the Apple
  // bridge serving the pair directly.
  // ---------------------------------------------------------------------------
  if (isLlmPair(pair)) {
    const { from, to } = parsePair(pair);
    const asrId = `tinyasr-${from}`;
    const legs = [`bergamot-${from}-en`, `bergamot-en-${to}`];
    // Cache-only reads: a load here NEVER downloads; a corrupt entry counts
    // as missing (it is evicted by the failed load, so a later retry heals).
    const loadOk = async (id: string): Promise<boolean> => {
      try {
        return !!(await store.load(id));
      } catch {
        return false;
      }
    };
    const asrOk = await loadOk(asrId);
    const legsOk = [await loadOk(legs[0]), await loadOk(legs[1])];
    if (asrOk && legsOk.every(Boolean)) {
      // Both pivot legs cached -> Bergamot stays the engine (unchanged #2
      // selection for a fully cached de<->vi pair).
      const runtimeOk = await opts.probeRuntime();
      return runtimeOk ? { mode: 'real', missingPacks: [] } : { mode: 'mock', missingPacks: [] };
    }
    // Legs not BOTH cached -> skip them (no download attempt, no error) and
    // let the packless Apple bridge serve the pair directly.
    const probeNative = opts.probeNative ?? nativeBridgeSupported;
    if (asrOk && (await probeNative())) {
      return { mode: 'real', missingPacks: [], mtEngine: 'native' };
    }
    // No viable packless engine: the legacy hard requirement stands (AC-15) —
    // the switch gate refuses with the full missing-pack list.
    const missingPacks = [...(asrOk ? [] : [asrId]), ...legs.filter((_, i) => !legsOk[i])];
    return { mode: 'mock', missingPacks };
  }

  const missingPacks: string[] = [];
  for (const id of requiredPackIds(pair)) {
    try {
      const bytes = await store.load(id);
      if (!bytes) missingPacks.push(id);
    } catch {
      // Corrupt cache entry: treat as missing, keep the session startable.
      missingPacks.push(id);
      break;
    }
  }
  if (missingPacks.length > 0) return { mode: 'mock', missingPacks };

  const runtimeOk = await opts.probeRuntime();
  return runtimeOk ? { mode: 'real', missingPacks: [] } : { mode: 'mock', missingPacks };
}
