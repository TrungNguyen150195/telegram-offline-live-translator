/**
 * Issue #69 Part 2 — silent ASR rollover kill-switch (house llmFlag pattern).
 *
 * DEFAULT: OFF — the rollover is a fresh behavior whose benefit is only
 * PROVEN by the Part-1 quality curve on real device sessions (AC-RO-9);
 * the measures-first house culture (#51/#55 precedent) keeps it off at
 * merge and flips it on only after device QA. Opt-in: localStorage
 * 'asr-rollover.v1' = 'on', or the build-time default VITE_ASR_ROLLOVER=on.
 * A stored value always wins over the build default. With the flag OFF the
 * pipeline arms NO rollover timer and every code path is byte-identical to
 * the pre-#69 behavior (AC-RO-1).
 */
export const ASR_ROLLOVER_FLAG_KEY = 'asr-rollover.v1';

export type FlagStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/**
 * Build-time default: OFF; force on with VITE_ASR_ROLLOVER=on. The storage
 * override always wins over the build default. (CI pins the env to 'off' in
 * vitest.config.ts — headless suites exercise the rollover explicitly through
 * the pipeline's `rollover` dep, not ambient storage.)
 */
export const ASR_ROLLOVER_ENABLED_DEFAULT: boolean = import.meta.env.VITE_ASR_ROLLOVER === 'on';

function safeStorage(): FlagStorage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* private mode / no storage */
  }
  return null;
}

export function isAsrRolloverEnabled(storage?: FlagStorage | null): boolean {
  const s = storage ?? safeStorage();
  try {
    const value = s?.getItem(ASR_ROLLOVER_FLAG_KEY);
    if (value === 'on') return true;
    if (value === 'off') return false;
  } catch {
    /* fall through to the build-time default */
  }
  return ASR_ROLLOVER_ENABLED_DEFAULT;
}

export function setAsrRolloverEnabled(on: boolean, storage?: FlagStorage | null): void {
  const s = storage ?? safeStorage();
  try {
    s?.setItem(ASR_ROLLOVER_FLAG_KEY, on ? 'on' : 'off');
  } catch {
    /* storage full/private — flag just stays at its default */
  }
}
