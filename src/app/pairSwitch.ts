/**
 * Hot pair switch orchestration (AC-8 + issue-2 follow-up): a language switch
 * must be self-sufficient — the new pair's model packs are ensured first
 * (cache-first, downloading gaps with the existing progress UI), engines are
 * re-selected/rebuilt for the new pair, and only then does the pipeline
 * switch (generation bump, captions cleared, no reload).
 *
 * Failure behavior (documented decision): if the new pair's packs cannot be
 * made available (download failed / offline with packs missing), the session
 * STAYS on the current pair and an actionable error is surfaced (AC-15).
 * Rationale: silently degrading the new pair to mock engines (or landing in
 * a real-ASR/mock-MT mixed state) was exactly the confusing failure mode
 * this fixes; recovery = fix connectivity and tap the pair again.
 */
import type { LangPair } from '../shared/types';
import type { EngineMode, LlmEngineKind, SelectionResult } from '../engines/selection';

export interface PairSwitchDeps {
  /** Cache-first model gate for the new pair (downloads gaps, reports progress). */
  ensureModels: (pair: LangPair) => Promise<{ ok: boolean; error: string | null }>;
  /** Capability-based engine selection for the new pair. */
  selectMode: (pair: LangPair) => Promise<SelectionResult>;
  currentMode: EngineMode;
  /**
   * #44 (D1 fix): the MT engine kind the CURRENT context was built with
   * (undefined = Bergamot-only). A hot switch must also rebuild when this
   * differs from the new selection — an en pair -> de<->vi switch would
   * otherwise silently keep the Bergamot routing (no LLM engine, no
   * indicator change), and de<->vi -> en pair would keep the LLM runtime.
   */
  currentMtEngine?: LlmEngineKind;
  /**
   * Dispose + recreate the engine context (called when the mode changes).
   * #44: the full selection is forwarded so the rebuilt context gets the LLM
   * engine kind ('llm-webgpu'/'llm-cpu') for de<->vi pairs.
   */
  rebuildContext: (mode: EngineMode, selection: SelectionResult) => void;
  /** setPair + pipeline.switchPair — the actual AC-8 hot switch. */
  applySwitch: (next: LangPair) => Promise<void>;
  /** Actionable error surfacing (banner taxonomy). */
  reportError: (message: string) => void;
}

/**
 * Returns true when the switch happened; false when it was refused (the
 * caller keeps the current pair — no broken/mixed-state session).
 */
export async function hotSwitchPair(
  deps: PairSwitchDeps,
  next: LangPair,
  current: LangPair,
): Promise<boolean> {
  if (next === current) return true;

  // (1) Packs first — cache-first, blocking the switch until done or failed.
  const ensured = await deps.ensureModels(next);
  if (!ensured.ok) {
    deps.reportError(ensured.error ?? `Could not prepare models for ${next}.`);
    return false;
  }

  // (2) Re-select engines for the new pair.
  const selection = await deps.selectMode(next);
  if (selection.mode === 'mock' && selection.missingPacks.length > 0) {
    // ensureModels degrades to ok when offline with cached packs — but the
    // new pair's packs are still missing, so a switch would produce a silent
    // mock-translation session. Refuse and stay on the working pair.
    deps.reportError(
      `Cannot switch to ${next}: model packs not installed and download failed ` +
        `(missing: ${selection.missingPacks.join(', ')}). Reconnect and tap the pair again.`,
    );
    return false;
  }

  // (3) Rebuild the engine context when the mode changes (real<->mock) OR
  // the selected MT engine kind differs (#44 D1 fix): within 'real' mode an
  // en pair -> de<->vi switch must swap the Bergamot-only context for the
  // LLM one (and back) — a stale context silently kept the English pivot.
  const mtEngineChanged =
    (selection.mtEngine ?? undefined) !== (deps.currentMtEngine ?? undefined);
  if (selection.mode !== deps.currentMode || mtEngineChanged) {
    deps.rebuildContext(selection.mode, selection);
  }

  // (4) AC-8 hot switch: generation bump, captions cleared, no reload.
  await deps.applySwitch(next);
  return true;
}
