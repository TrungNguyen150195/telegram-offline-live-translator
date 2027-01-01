/**
 * Issue #49 rework round 1 — non-blocking LLM pack OFFER (user-approved).
 *
 * Device finding: the #44 zero-download instant start means de<->vi sessions
 * never download the ~1.3 GB LLM pack, so the native llama.cpp tier (#49) can
 * never engage on device — the session silently stays on the Apple bridge.
 *
 * Product decision: the instant start STAYS INTACT (packIdsForPair consent
 * behavior unchanged); while a de<->vi session runs on a device with the
 * native plugin and the LLM pack is not yet available (neither natively
 * persisted nor web-cached) and the device is online, a DISMISSIBLE offer
 * banner proposes the one-time download. On accept: the EXISTING streaming
 * download pipeline (#46 semantics) runs, then the verified bytes are handed
 * to the native plugin exactly once (persistLlmPackToNative, OQ-2), then the
 * RUNNING session hot-switches to the native LLM engine without a restart
 * (same-pair engine rebuild + pipeline switchPair = generation bump/stale
 * drop, so in-flight segments never double-fire). Dismissal is
 * session-scoped (re-offer next session); a failed install may re-offer.
 */
import { AppError, ErrorCode, toAppError } from '../shared/errors';
import { diagLog } from '../shared/diag';
import { gateErrorMessage } from './modelGate';
import { fetchManifestWithLocalOverride } from '../models/planner';
import { persistLlmPackToNative } from '../models/nativePersist';
import { requiredLlmMtPackId } from '../models/packIds';
import type { ModelStore } from '../models/store';
import type { DownloadProgress } from '../models/downloader';
import type { EngineMode, LlmEngineKind, SelectionResult } from '../engines/selection';
import type { LangPair, ModelPackDescriptor } from '../shared/types';

export type NativeLlmOfferDecision =
  | 'offer'
  | 'not-llm-pair'
  | 'flag-off'
  | 'plugin-unavailable'
  | 'pack-available'
  | 'offline';

/**
 * Pure offer decision (all inputs pre-resolved by the caller so every
 * condition is headless-testable). The offer is ADDITIVE: it never blocks
 * the session start and never changes packIdsForPair's consent behavior.
 */
export function shouldOfferNativeLlm(
  deps: {
    llmEnabled: boolean;
    nativeSupported: boolean;
    packAvailable: boolean;
    online: boolean;
  },
  pair: LangPair,
): NativeLlmOfferDecision {
  const { from, to } = { from: pair.split('->')[0], to: pair.split('->')[1] };
  const isLlm = (from === 'de' && to === 'vi') || (from === 'vi' && to === 'de');
  if (!isLlm) return 'not-llm-pair';
  if (!deps.llmEnabled) return 'flag-off';
  if (!deps.nativeSupported) return 'plugin-unavailable';
  if (deps.packAvailable) return 'pack-available'; // natively persisted OR web-cached
  if (!deps.online) return 'offline';
  return 'offer';
}

/**
 * Session-scoped offer guard (the neural-voice offer's once-per-language
 * pattern): dismissal lives for the rest of the session; a FAILED install
 * resets the offered memo so the offer may fire again (dismissal still wins
 * — the user said no).
 *
 * Issue #62: the guard also tracks WHICH pack was last offered so a
 * model-picker override to a DIFFERENT missing pack supersedes the
 * shown/dismissed memo (explicit user intent) — `resetForPackChange`.
 */
export class NativeLlmOfferGuard {
  private dismissed = false;
  private offered = false;
  private lastOfferedPackId: string | null = null;

  canOffer(): boolean {
    return !this.dismissed;
  }

  get offerShown(): boolean {
    return this.offered;
  }

  markOffered(packId?: string): void {
    this.offered = true;
    if (packId !== undefined) this.lastOfferedPackId = packId;
  }

  dismiss(): void {
    this.dismissed = true;
  }

  /** Install failed -> clear the shown memo; the offer may re-fire. */
  resetForRetry(): void {
    this.offered = false;
  }

  /**
   * Issue #62: the override resolved to a DIFFERENT pack than the one this
   * guard already offered/dismissed — explicit user intent, so BOTH the
   * offered memo and the dismissal are cleared and the offer fires for the
   * new pack. Same-pack selections keep the session-scoped no-re-offer rule.
   */
  resetForPackChange(packId: string | null): void {
    if (this.lastOfferedPackId === packId) return;
    this.offered = false;
    this.dismissed = false;
    this.lastOfferedPackId = packId;
  }
}

export interface NativeLlmInstallDeps {
  /** Fresh ModelStore over the app cache (streaming download path, #46). */
  store: ModelStore;
  /** Manifest source (defaults to the app's override-aware fetcher). */
  fetchManifest?: () => Promise<ModelPackDescriptor[]>;
  /** Download progress per fraction (existing download state UI). */
  onProgress?: (p: DownloadProgress) => void;
  /**
   * One-time native handoff (OQ-2): defaults to persistLlmPackToNative —
   * verified bytes -> plugin exactly once, web GGUF bytes deleted, meta kept.
   */
  persistAfterInstall?: (store: ModelStore, packId: string) => Promise<boolean>;
  packId?: string;
}

export interface NativeLlmInstallResult {
  ok: boolean;
  /** Actionable error message in the existing taxonomy (AC-15) when !ok. */
  error: string | null;
}

/**
 * The ACCEPT path, part 1: download the LLM pack through the EXISTING
 * pipeline (ModelStore streaming install — progress, incremental checksum,
 * atomic publish) and then persist it natively (OQ-2). Never blocks or
 * touches the running session; failures surface through the returned typed
 * error so the caller can use the existing banner taxonomy.
 */
export async function installNativeLlmPack(deps: NativeLlmInstallDeps): Promise<NativeLlmInstallResult> {
  const packId = deps.packId ?? requiredLlmMtPackId();
  try {
    const manifest = await (deps.fetchManifest ?? (async () => fetchManifestWithLocalOverride(fetch)))();
    const pack = manifest.find((p) => p.id === packId);
    if (!pack) {
      throw new AppError(ErrorCode.DownloadFailed, `Pack ${packId} is missing from the release manifest`, true);
    }
    await deps.store.install(pack, deps.onProgress);
    diagLog(`native-llm offer: ${packId} installed, persisting natively…`);
    const persisted = await (deps.persistAfterInstall ?? persistLlmPackToNative)(deps.store, packId);
    if (!persisted) {
      diagLog('native-llm offer: native persist skipped/failed — the pack stays web-cached (wllama path)');
    }
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: gateErrorMessage(toAppError(err)) };
  }
}

export interface NativeLlmAdoptDeps {
  pair: LangPair;
  /**
   * D1 fix (QA rework round 2): live session-pair getter. When provided and
   * the session pair CHANGED since the offer was accepted (user switched pair
   * during the multi-minute download), the adopt is a SILENT no-op — never a
   * stale-pair pipeline revert. The pack stays installed + persisted; the
   * next selection/pair switch picks it up naturally.
   */
  currentPair?: () => LangPair;
  /** Capability-based re-selection (the App's selectEngines). */
  selectMode: (pair: LangPair) => Promise<SelectionResult>;
  /**
   * Rebuilds the engine context for the new selection (dispose + recreate —
   * the App's rebuildContext closure, shared with hotSwitchPair).
   */
  rebuildContext: (mode: EngineMode, selection: SelectionResult) => void;
  /**
   * Same-pair pipeline rebuild: generation bump + stale drop, so in-flight
   * segments of the OLD engine can never double-fire their onTranslated.
   */
  applyEngineRebuild: (pair: LangPair) => Promise<void>;
  reportError: (message: string) => void;
}

/**
 * The ACCEPT path, part 2: hot-switch the RUNNING session to the native LLM
 * engine WITHOUT restarting. The indicator/labels are owned by the
 * rebuildContext closure ('LLM · Native'); the pipeline's switchPair keeps
 * AC-8 stale-drop semantics for the same pair.
 */
export async function adoptNativeLlmEngine(deps: NativeLlmAdoptDeps): Promise<boolean> {
  try {
    // D1 fix: the session may have moved to another pair during the download.
    // Reverting the pipeline to the accepted (stale) pair would silently
    // translate in the wrong direction — skip instead (silent: the session
    // legitimately moved on; the pack remains available for the next start).
    if (deps.currentPair && deps.currentPair() !== deps.pair) {
      diagLog('native-llm adopt: session pair changed during the download — engine switch skipped');
      return false;
    }
    const selection = await deps.selectMode(deps.pair);
    if (selection.mtEngine !== 'llm-native') {
      deps.reportError(
        'The on-device LLM engine is not available after the download. The session stays on the current engine — you can retry later.',
      );
      return false;
    }
    deps.rebuildContext(selection.mode, selection);
    await deps.applyEngineRebuild(deps.pair);
    return true;
  } catch (err) {
    // Never an unhandled rejection (the accept handler is fire-and-forget):
    // the session stays on the current engine, error via the existing taxonomy.
    deps.reportError(gateErrorMessage(toAppError(err)));
    return false;
  }
}

/** Exposed for tests/type-safety: the LLM engine kind the adopt path expects. */
export const NATIVE_LLM_ENGINE_KIND: LlmEngineKind = 'llm-native';
