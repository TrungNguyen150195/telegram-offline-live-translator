/**
 * Issue #44 (QA note) — LLM feature-flag unit tests: the default-OFF gate
 * (AC-LLM-12: LLM must not be the de<->vi release default until the quality
 * gate passes), the persisted override, and the pair scoping.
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

describe('llmFlag (#44 opt-in gate)', () => {
  it('defaults OFF when no override exists (AC-LLM-12: not the de<->vi release default)', () => {
    expect(isLlmMtEnabled(fakeStorage())).toBe(false);
    expect(isLlmMtEnabled(null)).toBe(false); // no storage at all
  });

  it("persisted 'on' enables, 'off' disables — override wins over the default", () => {
    expect(isLlmMtEnabled(fakeStorage({ [LLM_MT_FLAG_KEY]: 'on' }))).toBe(true);
    expect(isLlmMtEnabled(fakeStorage({ [LLM_MT_FLAG_KEY]: 'off' }))).toBe(false);
    // junk values fall back to the default (OFF)
    expect(isLlmMtEnabled(fakeStorage({ [LLM_MT_FLAG_KEY]: 'yes' }))).toBe(false);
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
    const off = fakeStorage();
    expect(llmMtForPair('de->vi', on)).toBe(true);
    expect(llmMtForPair('vi->de', on)).toBe(true);
    expect(llmMtForPair('de->en', on)).toBe(false);
    expect(llmMtForPair('en->de', on)).toBe(false);
    expect(llmMtForPair('de->vi', off)).toBe(false);
    // a throwing storage degrades to the default (OFF) — never throws
    expect(llmMtForPair('de->vi', fakeStorage({}, true))).toBe(false);
  });
});
