/**
 * Issue #44 — LLM translator feature flag.
 *
 * DEFAULT: OFF — the AC-LLM-12 Vietnamese quality gate has not passed on
 * device yet, and until then the LLM engine must NOT be the de<->vi default
 * in a release build. Enable it with a build-time default (VITE_LLM_MT=on —
 * how the device QA spike runs) or per user/storage override (localStorage
 * 'llm-mt.v1' = 'on'), which always wins over the build default.
 */
import type { LangPair } from '../../shared/types';
import { isLlmPair } from '../../models/packIds';

export const LLM_MT_FLAG_KEY = 'llm-mt.v1';

export type FlagStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/**
 * Build-time default: OFF until the AC-LLM-12 quality gate passes; a device
 * QA build opts in with VITE_LLM_MT=on (release builds can force it off with
 * VITE_LLM_MT=off independently of the storage override flip).
 */
export const LLM_MT_ENABLED_DEFAULT: boolean = import.meta.env.VITE_LLM_MT === 'on';

function safeStorage(): FlagStorage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* private mode / no storage */
  }
  return null;
}

export function isLlmMtEnabled(storage?: FlagStorage | null): boolean {
  const s = storage ?? safeStorage();
  try {
    const value = s?.getItem(LLM_MT_FLAG_KEY);
    if (value === 'on') return true;
    if (value === 'off') return false;
  } catch {
    /* fall through to the build-time default */
  }
  return LLM_MT_ENABLED_DEFAULT;
}

export function setLlmMtEnabled(on: boolean, storage?: FlagStorage | null): void {
  const s = storage ?? safeStorage();
  try {
    s?.setItem(LLM_MT_FLAG_KEY, on ? 'on' : 'off');
  } catch {
    /* storage full/private — flag just stays at its default */
  }
}

/** The LLM path applies only to de<->vi pairs AND an enabled flag. */
export function llmMtForPair(pair: LangPair, storage?: FlagStorage | null): boolean {
  return isLlmPair(pair) && isLlmMtEnabled(storage);
}
