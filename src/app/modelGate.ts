/**
 * App-level model gate (AC-14/AC-15) — extracted from App.tsx so the
 * cache-first/offline semantics are unit-testable headlessly.
 *
 * Semantics:
 *  - Fully cached pair  -> { ok: true, offline: false } with ZERO network
 *    calls (ensurePairModels consults the cache before any fetch).
 *  - Missing packs + network failure (manifest or download) -> the typed
 *    NETWORK_OFFLINE error degrades to the non-blocking, dismissible offline
 *    banner and the session still starts from the cached packs ({ ok: true,
 *    offline: true }) — AC-14.
 *  - Any other failure (quota, checksum, HTTP 4xx/5xx, pack missing from the
 *    manifest) -> { ok: false, error } with an actionable message — AC-15.
 */
import { AppError, ErrorCode, toAppError } from '../shared/errors';
import type { LangPair } from '../shared/types';
import type { ModelStore } from '../models/store';
import { ensurePairModels, fetchManifestWithLocalOverride, requiredPackIds } from '../models/planner';
import { isNativeModelPersisted, nativeLlmPackAvailable } from '../models/nativePersist';
import { requiredLlmMtPackId } from '../models/packIds';
import type { DownloadProgress } from '../models/downloader';
import { diagLog } from '../shared/diag';

export interface ModelGateResult {
  /** True when the session may start (cached packs usable). */
  ok: boolean;
  /** Show the non-blocking offline banner (AC-14); session still starts. */
  offline: boolean;
  /** Blocking, actionable error message (AC-15); session must not start. */
  error: string | null;
}

export interface ModelGateDeps {
  store: ModelStore;
  /** Injectable fetch for tests (defaults to global fetch). */
  fetchFn?: typeof fetch;
  /** Download progress per pack id (AC-9 percentage banner). */
  onProgress?: (packId: string, progress: DownloadProgress) => void;
  /**
   * #44: injectable pack-id derivation (defaults to requiredPackIds). The App
   * passes the LLM-aware resolver so a de<->vi pair requires tinyasr-<from> +
   * the LLM pack instead of the two Bergamot pivot legs (AC-LLM-6/9).
   */
  packIds?: (pair: LangPair) => string[];
  /**
   * Issue #49: runs after a pack's verified install (the LLM pack hands its
   * bytes to the native llama.cpp plugin exactly once, then the web GGUF
   * bytes are deleted — AC-NLM-4/OQ-2). Add-on only; never blocks the gate.
   */
  afterPackInstall?: (packId: string) => Promise<void>;
}

export async function ensureModelsForPair(
  deps: ModelGateDeps,
  pair: LangPair,
): Promise<ModelGateResult> {
  try {
    diagLog('gate: start ensurePairModels');
    await ensurePairModels(
      deps.store,
      pair,
      (fetchFn) => fetchManifestWithLocalOverride(fetchFn),
      deps.fetchFn ?? fetch,
      deps.onProgress,
      {
        ...(deps.packIds ? { packIds: deps.packIds } : {}),
        ...(deps.afterPackInstall ? { afterPackInstall: deps.afterPackInstall } : {}),
      },
    );
    diagLog('gate: ensurePairModels OK');
    return { ok: true, offline: false, error: null };
  } catch (err) {
    const appErr = toAppError(err);
    // AC-14: offline with cached packs is non-blocking — degrade to the
    // dismissible banner and start the session from cache.
    diagLog(`gate: result=${appErr.code} ${appErr.message.slice(0, 80)}`);
    if (appErr.code === ErrorCode.NetworkOffline) {
      return { ok: true, offline: true, error: null };
    }
    // [diag] surface gate failures in the device console (issue #46 investigation)
    console.error('[model-gate] failed:', appErr.code, appErr.message);
    return { ok: false, offline: false, error: gateErrorMessage(appErr) };
  }
}

/** Actionable error copy (AC-15): quota guidance / retry-later. */
export function gateErrorMessage(err: AppError): string {
  if (err.code === ErrorCode.StorageQuotaExceeded) {
    return 'Not enough storage for models. Free up space (or clear cached models below) and retry.';
  }
  if (err.code === ErrorCode.ChecksumMismatch) {
    return 'Model download was corrupted. Tap Start again to retry.';
  }
  return `${err.message} You can retry later.`;
}

// ---------------------------------------------------------------------------
// Issue #10: ask before downloading — plan-only step (no downloads here).
// ---------------------------------------------------------------------------

/** One missing required pack, with its advertised size. */
export interface PlannedPack {
  id: string;
  bytes: number;
}

export interface ModelPlan {
  /** True when every required pack is already cached — nothing to ask. */
  complete: boolean;
  /**
   * Missing packs + offline: downloads are impossible right now, so there is
   * NOTHING to consent to — the caller keeps the existing non-blocking
   * offline-banner behavior instead of prompting (AC-DL-6).
   */
  offline: boolean;
  /** Missing packs + their advertised bytes (empty unless consent applies). */
  missing: PlannedPack[];
  totalBytes: number;
  /** Blocking, actionable planning failure (AC-15); no prompt in this case. */
  error: string | null;
}

/**
 * Cache-first PLAN for a pair: which required packs are missing and how big
 * they are, WITHOUT downloading anything (issue #10, AC-DL-1..6).
 * - Fully cached -> complete, ZERO network calls (AC-DL-5 / AC-14).
 * - Missing + online -> fetches the manifest (sizes are needed for the
 *   consent prompt) and lists the gaps; no install is started.
 * - Missing + offline -> `offline: true`, no prompt data (AC-DL-6).
 * - Any other failure (corrupt cached pack, HTTP/manifest problems) ->
 *   actionable `error` per the existing taxonomy (AC-15) — planning NEVER
 *   throws, so the void App handlers always get a reportable result.
 */
export async function planModelsForPair(
  deps: { store: ModelStore; fetchFn?: typeof fetch; packIds?: (pair: LangPair) => string[] },
  pair: LangPair,
): Promise<ModelPlan> {
  // QA D1 (issue #10): a CORRUPT cached pack makes store.load throw
  // AppError(ChecksumMismatch). Without this guard the plan would reject and
  // the rejection would escape the void startSession()/switchPair() handlers
  // — no banner, no consent, no session, zero feedback. Report it through
  // the existing actionable taxonomy instead (AC-15; the corrupt entry is
  // evicted by the failed load, so a retry self-heals).
  const ids = (deps.packIds ?? requiredPackIds)(pair);
  const missingIds: string[] = [];
  try {
    for (const id of ids) {
      // Issue #49: the LLM pack is "installed" for planning when it is
      // web-cached OR already persisted as the native sandbox file.
      const webCached = await deps.store.load(id);
      const nativeAvailable = !webCached && id === requiredLlmMtPackId() && (await nativeLlmPackAvailable(deps.store, id));
      if (!webCached && !nativeAvailable) missingIds.push(id);
      // Device-QA defect #3 cleanup (issue #49): when the LLM pack is BOTH
      // web-cached AND natively persisted, the web copy is redundant (OQ-2 —
      // the native sandbox file is the storage of record). This per-session
      // planning gate is the "next persist opportunity" that drops a copy
      // whose OQ-2 delete was missed (e.g. the stale ~1.2 GB web copy the
      // failed on-device handoff left behind). Same semantics as
      // persistLlmPackToNative's early branch; best-effort — a failure only
      // means the copy is reclaimed on a later gate.
      if (webCached && id === requiredLlmMtPackId()) {
        try {
          const meta = await deps.store.getMeta(id);
          if (meta && (await isNativeModelPersisted(id, meta.sha256))) {
            await deps.store.deletePackBytes(id);
            diagLog(`model gate: dropped the redundant web copy of ${id} (natively persisted, OQ-2)`);
          }
        } catch {
          /* best-effort — the copy is reclaimed on a later gate */
        }
      }
    }
  } catch (err) {
    return { complete: false, offline: false, missing: [], totalBytes: 0, error: gateErrorMessage(toAppError(err)) };
  }
  if (missingIds.length === 0) {
    return { complete: true, offline: false, missing: [], totalBytes: 0, error: null };
  }
  try {
    const manifest = await fetchManifestWithLocalOverride(deps.fetchFn ?? fetch);
    const byId = new Map(manifest.map((p) => [p.id, p]));
    const missing: PlannedPack[] = [];
    for (const id of missingIds) {
      const pack = byId.get(id);
      if (!pack) {
        throw new AppError(ErrorCode.DownloadFailed, `Pack ${id} is missing from the release manifest`, true);
      }
      missing.push({ id: pack.id, bytes: pack.bytes });
    }
    return {
      complete: false,
      offline: false,
      missing,
      totalBytes: missing.reduce((n, p) => n + p.bytes, 0),
      error: null,
    };
  } catch (err) {
    const appErr = toAppError(err);
    if (appErr.code === ErrorCode.NetworkOffline) {
      // AC-DL-6: offline + missing -> existing degraded behavior, no prompt.
      return { complete: false, offline: true, missing: [], totalBytes: 0, error: null };
    }
    return { complete: false, offline: false, missing: [], totalBytes: 0, error: gateErrorMessage(appErr) };
  }
}
