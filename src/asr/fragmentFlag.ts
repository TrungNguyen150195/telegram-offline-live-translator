/**
 * Issue #53 — fragment-merge policy kill-switch (house llmFlag pattern).
 *
 * DEFAULT: ON — the merge policy is the shipped behavior (sub-threshold
 * finalized segments are buffered and merged into the next finalized
 * segment, never translated solo). Opt-out: the persisted override
 * localStorage 'asr-fragment-merge.v1' = 'off' or the build-time default
 * VITE_ASR_FRAGMENT_MERGE=off (release builds / CI can force it off
 * independently); a stored 'on' always wins over a build-time off. With
 * the policy OFF the pipeline's FINAL handling is byte-identical to the
 * pre-#53 behavior (AC-FRAG-11 kill-switch).
 */
export const FRAGMENT_MERGE_FLAG_KEY = 'asr-fragment-merge.v1';

export type FlagStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/**
 * Build-time default: ON; force off with VITE_ASR_FRAGMENT_MERGE=off. The
 * storage override always wins over the build default. (CI pins the env to
 * 'off' in vitest.config.ts — headless suites exercise the policy explicitly
 * through the pipeline dep, not ambient storage.)
 */
export const FRAGMENT_MERGE_ENABLED_DEFAULT: boolean = import.meta.env.VITE_ASR_FRAGMENT_MERGE !== 'off';

function safeStorage(): FlagStorage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* private mode / no storage */
  }
  return null;
}

export function isFragmentMergeEnabled(storage?: FlagStorage | null): boolean {
  const s = storage ?? safeStorage();
  try {
    const value = s?.getItem(FRAGMENT_MERGE_FLAG_KEY);
    if (value === 'on') return true;
    if (value === 'off') return false;
  } catch {
    /* fall through to the build-time default */
  }
  return FRAGMENT_MERGE_ENABLED_DEFAULT;
}

export function setFragmentMergeEnabled(on: boolean, storage?: FlagStorage | null): void {
  const s = storage ?? safeStorage();
  try {
    s?.setItem(FRAGMENT_MERGE_FLAG_KEY, on ? 'on' : 'off');
  } catch {
    /* storage full/private — flag just stays at its default */
  }
}
