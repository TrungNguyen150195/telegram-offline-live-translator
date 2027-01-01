/**
 * Issue #69 Part 3 — stable-tail captions kill-switch (house llmFlag pattern).
 *
 * DEFAULT: OFF — the mask changes what partial captions show mid-utterance;
 * it flips on only after device QA confirms no regression in caption
 * comprehension (OQ-1). Opt-in: localStorage 'captions-stable-tail.v1' =
 * 'on', or the build-time default VITE_ASR_STABLE_TAIL=on. A stored value
 * always wins over the build default. With the flag OFF the partial
 * rendering is byte-identical to the pre-#69 behavior (AC-ST-1).
 */
export const STABLE_TAIL_FLAG_KEY = 'captions-stable-tail.v1';

export type FlagStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/**
 * Build-time default: OFF; force on with VITE_ASR_STABLE_TAIL=on. The
 * storage override always wins over the build default. (CI pins the env to
 * 'off' in vitest.config.ts — headless suites exercise the mask explicitly
 * through the pipeline's `stableTail` dep, not ambient storage.)
 */
export const STABLE_TAIL_ENABLED_DEFAULT: boolean = import.meta.env.VITE_ASR_STABLE_TAIL === 'on';

function safeStorage(): FlagStorage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* private mode / no storage */
  }
  return null;
}

export function isStableTailEnabled(storage?: FlagStorage | null): boolean {
  const s = storage ?? safeStorage();
  try {
    const value = s?.getItem(STABLE_TAIL_FLAG_KEY);
    if (value === 'on') return true;
    if (value === 'off') return false;
  } catch {
    /* fall through to the build-time default */
  }
  return STABLE_TAIL_ENABLED_DEFAULT;
}

export function setStableTailEnabled(on: boolean, storage?: FlagStorage | null): void {
  const s = storage ?? safeStorage();
  try {
    s?.setItem(STABLE_TAIL_FLAG_KEY, on ? 'on' : 'off');
  } catch {
    /* storage full/private — flag just stays at its default */
  }
}
