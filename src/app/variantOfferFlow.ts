/**
 * Issue #17 — variant-pack offer decision + install outcome, extracted from
 * `App.tsx` so the banner semantics (AC-1 dismiss-on-success, AC-5
 * failed-install state) are headless-testable. `App.tsx` stays orchestration
 * only: it maps the outcome onto its `variantOffer` / `download` /
 * `downloadError` state.
 */
import { toAppError } from '../shared/errors';
import { shouldOfferVariantPack } from '../speech/variantOffer';
import { fetchManifestWithLocalOverride } from '../models/planner';
import { neuralTtsPackId } from '../models/packIds';
import type { Lang, ModelPackDescriptor } from '../shared/types';
import type { DownloadProgress } from '../models/downloader';
import { gateErrorMessage } from './modelGate';

/**
 * The full offer gate for the `tts-<lang>-2` banner (issue #17 AC-3):
 * the offer is shown only when
 *  - the #15 base gate passes (the neural path can actually speak the
 *    language — base `tts-<lang>` pack installed),
 *  - the variant pack is NOT already installed (`installedVoices(lang) < 2`
 *    — the cross-session suppression signal; installation persists in the
 *    ModelStore, so a fresh session with the pack in never re-offers), and
 *  - the one-time per-session policy slot is still open (declines and shown
 *    offers are not repeated within a session — issue #14 semantics).
 *
 * Pure decision logic; the caller consumes the policy slot only when a
 * banner is actually shown.
 */
export function decideVariantOffer(input: {
  baseSpeakable: boolean;
  installedVoices: number;
  alreadyOffered: boolean;
}): boolean {
  return input.baseSpeakable && shouldOfferVariantPack(input.installedVoices, input.alreadyOffered);
}

/** Injectable dependencies of {@link installVariantPack} (App owns the real ones). */
export interface VariantInstallDeps {
  fetchFn: typeof fetch;
  /** Pack store used for the consented install (ModelStore in App). */
  store: { install(pack: ModelPackDescriptor, onProgress?: (p: DownloadProgress) => void): Promise<unknown> };
  onProgress(id: string, fraction: number): void;
  /** Post-install re-scan (routing view + storage panel) in App. */
  refresh(): Promise<void>;
}

/** Outcome of a variant install; App maps both onto its banner state. */
export type VariantInstallResult = { ok: true } | { ok: false; error: string };

/**
 * Install the offered variant voice pack (`tts-<lang>-2`) through the same
 * consented download pipeline as every other pack. Never throws: any failure
 * (manifest entry missing / 404 / network / quota / sha mismatch) comes back
 * as `{ ok: false, error }` with the AC-15 actionable message; success is
 * `{ ok: true }` after the post-install re-scan.
 */
export async function installVariantPack(lang: Lang, deps: VariantInstallDeps): Promise<VariantInstallResult> {
  try {
    const manifest = await fetchManifestWithLocalOverride(deps.fetchFn);
    const pack = manifest.find((p) => p.id === neuralTtsPackId(lang, 1));
    if (!pack) throw new Error(`Neural voice pack 'tts-${lang}-2' is not in the manifest`);
    await deps.store.install(pack, (p) => deps.onProgress(pack.id, p.fraction));
    await deps.refresh();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: gateErrorMessage(toAppError(err)) };
  }
}
