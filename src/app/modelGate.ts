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
import { ensurePairModels, fetchManifestWithLocalOverride } from '../models/planner';
import type { DownloadProgress } from '../models/downloader';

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
}

export async function ensureModelsForPair(
  deps: ModelGateDeps,
  pair: LangPair,
): Promise<ModelGateResult> {
  try {
    await ensurePairModels(
      deps.store,
      pair,
      (fetchFn) => fetchManifestWithLocalOverride(fetchFn),
      deps.fetchFn ?? fetch,
      deps.onProgress,
    );
    return { ok: true, offline: false, error: null };
  } catch (err) {
    const appErr = toAppError(err);
    // AC-14: offline with cached packs is non-blocking — degrade to the
    // dismissible banner and start the session from cache.
    if (appErr.code === ErrorCode.NetworkOffline) {
      return { ok: true, offline: true, error: null };
    }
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
