/**
 * Issue #44 — LLM translator feature flag.
 *
 * DEFAULT: ON (issue #49, AC-NLM-13) — the #44 de<->vi quality gate passed
 * and the native llama.cpp runtime (plus the wllama fallback chain) is the
 * de<->vi default whenever the pack + a runtime are available. Opt-out: the
 * persisted override localStorage 'llm-mt.v1' = 'off' or the build-time
 * default VITE_LLM_MT=off (release builds can force it off independently);
 * a stored 'on' always wins over a build-time off.
 */
import type { LangPair } from '../../shared/types';
import { isLlmPair } from '../../models/packIds';

export const LLM_MT_FLAG_KEY = 'llm-mt.v1';

export type FlagStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/**
 * Build-time default: ON since #49 (AC-NLM-13); force it off with
 * VITE_LLM_MT=off. The storage override always wins over the build default.
 */
export const LLM_MT_ENABLED_DEFAULT: boolean = import.meta.env.VITE_LLM_MT !== 'off';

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
