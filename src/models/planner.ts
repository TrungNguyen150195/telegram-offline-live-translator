/**
 * Model readiness planner (AC-14 fix).
 *
 * The cache is ALWAYS consulted before any network access: if every pack
 * required for the pair is already installed, no manifest fetch happens and
 * the session starts from cache with zero network calls. Only missing packs
 * trigger a manifest fetch; a network failure while offline then surfaces as
 * a non-blocking offline state instead of blocking the session.
 */
import type { LangPair, ModelPackDescriptor } from '../shared/types';
import { AppError, ErrorCode } from '../shared/errors';
import type { ModelStore } from './store';
import type { DownloadProgress } from './downloader';
import { assetUrl } from '../shared/assetUrl';
import { requiredPackIds, requiredPackIdsForLlm, requiredLlmMtPackId } from './packIds';
import { nativeLlmPackAvailable } from './nativePersist';

// packIds.ts is the single source of truth for the id convention; re-exported
// here so planner consumers have one import site.
export { requiredPackIds };

/**
 * Issue #49: the LLM pack counts as available for a de<->vi pair when it is
 * web-cached OR already persisted as the native sandbox file (after the
 * one-time persist handoff the web GGUF bytes are deleted and only the meta
 * entry stays — AC-NLM-4/OQ-2).
 *
 * Issue #57 (AC-57-3): the LLM pack is the RESOLVED id (RAM threshold via the
 * deviceMemory seam + rollout gate + override), not a hardcoded constant.
 */
async function isPackAvailable(store: ModelStore, id: string): Promise<boolean> {
  if (await store.load(id)) return true;
  return id === requiredLlmMtPackId() && (await nativeLlmPackAvailable(store, id));
}

/**
 * AC-14 gate: cache-first readiness check with checksum-verified reads
 * (non-regression invariant). Verifies required packs via ModelStore.load()
 * (which re-verifies the SHA-256 on every read and evicts corrupt entries)
 * before any network access, and reports what is missing so the caller can
 * download just the gap (progress per pack, AC-9) or show the non-blocking
 * offline banner (AC-14) with retryable errors (AC-15).
 */
export async function packsReadyOrOffline(
  store: ModelStore,
  pair: LangPair,
  // Issue #44: `llm: true` checks the direct LLM MT path's pack set for
  // de<->vi pairs (tinyasr-<from> + llm pack; NO Bergamot pivot legs).
  // Issue #57: `llm` may also carry the pack-selection options (RAM threshold
  // via the deviceMemory seam, rollout gate, override) so post-gate readiness
  // is testable headlessly; a plain `true` uses the module resolution.
  opts: { llm?: boolean | import('./packIds').LlmPackSelectionOptions } = {},
): Promise<{ ready: boolean; missing: string[] }> {
  const llmOpts = typeof opts.llm === 'object' ? opts.llm : {};
  const ids = opts.llm ? requiredPackIdsForLlm(pair, llmOpts) : requiredPackIds(pair);
  const missing: string[] = [];
  for (const id of ids) {
    if (!(await isPackAvailable(store, id))) missing.push(id);
  }
  return { ready: missing.length === 0, missing };
}

export interface ManifestFetcher {
  (fetchFn: typeof fetch): Promise<ModelPackDescriptor[]>;
}

async function fetchManifestAt(fetchFn: typeof fetch, url: string): Promise<ModelPackDescriptor[]> {
  let res: Response;
  try {
    // Issue #36: bypass the browser HTTP cache — a heuristically cached stale
    // manifest would keep a freshly deployed release unseen across reloads.
    // The single chokepoint covers modelGate and the direct App call sites.
    res = await fetchFn(url, { cache: 'no-store' });
  } catch (err) {
    throw new AppError(ErrorCode.NetworkOffline, `Cannot reach ${url}`, true, err);
  }
  if (!res.ok) {
    throw new AppError(ErrorCode.DownloadFailed, `Manifest fetch failed: HTTP ${res.status}`, true);
  }
  return (await res.json()) as ModelPackDescriptor[];
}

/**
 * Fetch the release manifest, mapping transport failures to the typed
 * errors so the UI can react per AC-9/AC-14/AC-15.
 */
export async function fetchPackManifest(
  fetchFn: typeof fetch,
  // Deploy-base-aware (GitHub Pages subpath); resolves to /models/manifest.json at the root.
  url: string = assetUrl('models/manifest.json'),
): Promise<ModelPackDescriptor[]> {
  return fetchManifestAt(fetchFn, url);
}

/**
 * Manifest resolution with a dev override (issue #2): a machine that ran
 * `npm run fetch:models` serves `models/manifest.local.json` (real artifacts
 * + real SHA-256 checksums, gitignored); everywhere else the committed
 * `models/manifest.json` is used.
 *
 * Every URL except the LAST one (the dev override) falls through to the next
 * url on ANY failure — 404 ("no local override here"), a 200 response with an
 * HTML/invalid body (SPA fallback), or a network error — with a debug log and
 * continue (issue #38). The LAST url (the committed manifest) keeps strict
 * error propagation, so the AC-14/AC-15 offline semantics are unchanged
 * (exactly one fetch when offline) and final-URL errors map exactly as before.
 */
export async function fetchManifestWithLocalOverride(
  fetchFn: typeof fetch,
  urls: string[] = [assetUrl('models/manifest.local.json'), assetUrl('models/manifest.json')],
): Promise<ModelPackDescriptor[]> {
  const last = urls.length - 1;
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    try {
      return await fetchManifestAt(fetchFn, url);
    } catch (err) {
      if (i === last) throw err;
      console.debug(
        `[planner] local-override manifest ${url} unavailable (${err instanceof Error ? err.message : String(err)}); falling through to the committed manifest`,
      );
    }
  }
  throw new AppError(ErrorCode.DownloadFailed, 'No manifest urls provided', true);
}

export interface PlanResult {
  /** True when running with cached packs and no network (non-blocking). */
  offline: boolean;
  /** Packs that were found in cache (no download needed). */
  cached: string[];
  /** Packs downloaded during this call. */
  installed: string[];
}

/**
 * Ensure all packs for `pair` are available, cache-first (AC-14).
 * - Everything cached: returns immediately, never touches the network.
 * - Some missing: fetches the manifest and installs them (progress per pack).
 * - Missing + network failure: throws AppError(NetworkOffline) so the caller
 *   shows the non-blocking offline banner; cached packs remain usable.
 * - Other failures (checksum, HTTP, quota) propagate as actionable errors.
 */
export async function ensurePairModels(
  store: ModelStore,
  pair: LangPair,
  manifestFetcher: ManifestFetcher,
  fetchFn: typeof fetch = fetch,
  onProgress?: (packId: string, p: DownloadProgress) => void,
  // Issue #44: injectable pack-id derivation (LLM-aware set for de<->vi).
  // Issue #49: afterPackInstall — the one-time native persist handoff add-on
  // (runs after the verified install of the LLM pack, never blocking it).
  opts: { packIds?: (pair: LangPair) => string[]; afterPackInstall?: (packId: string) => Promise<void> } = {},
): Promise<PlanResult> {
  const ids = (opts.packIds ?? requiredPackIds)(pair);
  const cached: string[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    if (await isPackAvailable(store, id)) cached.push(id);
    else missing.push(id);
  }
  if (missing.length === 0) return { offline: false, cached, installed: [] };

  const manifest = await manifestFetcher(fetchFn);
  const byId = new Map(manifest.map((p) => [p.id, p]));
  const installed: string[] = [];
  for (const id of missing) {
    const pack = byId.get(id);
    if (!pack) {
      throw new AppError(
        ErrorCode.DownloadFailed,
        `Pack ${id} is missing from the release manifest`,
        true,
      );
    }
    await store.install(pack, onProgress ? (p) => onProgress(id, p) : undefined);
    installed.push(id);
    // Issue #49 add-on (AC-NLM-4): the verified bytes are handed to the
    // native plugin exactly once, then the web GGUF copy is deleted (OQ-2).
    await opts.afterPackInstall?.(id);
  }
  return { offline: false, cached, installed };
}

