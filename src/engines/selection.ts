/**
 * Engine selection (issue #2): real WASM engines when the model packs are
 * installed/cached and the WASM runtimes are present, mock engines otherwise
 * (demo mode always stays on mocks so the app stays explorable everywhere).
 *
 * Selection is deliberately conservative: ANY doubt (pack missing or corrupt,
 * runtime asset missing or unreachable) falls back to the mock engines, and
 * the session still starts. The UI badge shows which mode is active.
 */
import type { LangPair } from '../shared/types';
import type { ModelStore } from '../models/store';
import { requiredPackIds } from '../models/packIds';
import { assetUrl } from '../shared/assetUrl';

export type EngineMode = 'real' | 'mock';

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
}

/**
 * Engine selection for a pair. `demoMode` always selects mocks. A pack that
 * fails to load (corrupt cache entry — store.load evicts it and throws) is
 * treated as missing -> mock mode, session still starts.
 */
export async function selectEngineMode(
  store: ModelStore,
  pair: LangPair,
  opts: { demoMode: boolean; probeRuntime: RuntimeProbe },
): Promise<SelectionResult> {
  if (opts.demoMode) return { mode: 'mock', missingPacks: [] };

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
