/**
 * Issue #49 (AC-NLM-13) — LLM feature-flag tests after the DEFAULT ON flip:
 * the persisted opt-out override, junk values, pair scoping, and the throwing
 * storage degradation. (The pre-#49 default-OFF gate, AC-LLM-12, is replaced
 * by the ON default now that the #44 quality gate has passed.)
 */
import { describe, expect, it } from 'vitest';
import {
  isLlmMtEnabled,
  llmMtForPair,
  LLM_MT_FLAG_KEY,
  setLlmMtEnabled,
  type FlagStorage,
} from '../src/mt/llm/llmFlag';

function fakeStorage(initial: Record<string, string> = {}, throwing = false): FlagStorage & { written: Record<string, string> } {
  const written: Record<string, string> = { ...initial };
  return {
    written,
    getItem(key: string): string | null {
      if (throwing) throw new Error('storage blocked');
      return written[key] ?? null;
    },
    setItem(key: string, value: string): void {
      if (throwing) throw new Error('storage blocked');
      written[key] = value;
    },
  };
}

describe('llmFlag (#49 default-ON gate, AC-NLM-13)', () => {
  it('defaults ON when no override exists (LLM is the de<->vi default)', () => {
    expect(isLlmMtEnabled(fakeStorage())).toBe(true);
    expect(isLlmMtEnabled(null)).toBe(true); // no storage at all
  });

  it("persisted 'on' enables, 'off' disables — override wins over the default", () => {
    expect(isLlmMtEnabled(fakeStorage({ [LLM_MT_FLAG_KEY]: 'on' }))).toBe(true);
    expect(isLlmMtEnabled(fakeStorage({ [LLM_MT_FLAG_KEY]: 'off' }))).toBe(false);
    // junk values fall back to the default (ON since #49)
    expect(isLlmMtEnabled(fakeStorage({ [LLM_MT_FLAG_KEY]: 'yes' }))).toBe(true);
  });

  it('setLlmMtEnabled persists the override; a throwing storage never crashes', () => {
    const storage = fakeStorage();
    setLlmMtEnabled(true, storage);
    expect(storage.written[LLM_MT_FLAG_KEY]).toBe('on');
    expect(isLlmMtEnabled(storage)).toBe(true);
    setLlmMtEnabled(false, storage);
    expect(storage.written[LLM_MT_FLAG_KEY]).toBe('off');
    expect(() => setLlmMtEnabled(true, fakeStorage({}, true))).not.toThrow();
  });

  it('llmMtForPair: flag AND de<->vi pair (en pairs never take the LLM path)', () => {
    const on = fakeStorage({ [LLM_MT_FLAG_KEY]: 'on' });
    const off = fakeStorage({ [LLM_MT_FLAG_KEY]: 'off' });
    expect(llmMtForPair('de->vi', on)).toBe(true);
    expect(llmMtForPair('vi->de', on)).toBe(true);
    expect(llmMtForPair('de->en', on)).toBe(false);
    expect(llmMtForPair('en->de', on)).toBe(false);
    // explicit opt-out restores Bergamot-only behavior for de<->vi (AC-NLM-13)
    expect(llmMtForPair('de->vi', off)).toBe(false);
    // a throwing storage degrades to the default (ON) — never throws
    expect(llmMtForPair('de->vi', fakeStorage({}, true))).toBe(true);
  });
});
