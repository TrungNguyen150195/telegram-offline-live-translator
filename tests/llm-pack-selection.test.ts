/**
 * Issue #57 — Qwen3-4B Q4_K_M pack adoption (headless, model layers mocked).
 *
 * Covers:
 *   - AC-57-1a: the manifest pin (4B entry + the 1.7B entry RETAINED).
 *   - AC-57-2a: packIds single-source-of-truth (LLM_MT_PACK_ID = 4B; exactly
 *     ONE resolved LLM pack per de<->vi set; isLlmPair unchanged).
 *   - AC-57-3a: the deviceMemory seam (new in #57).
 *   - AC-57-3b/3c: the >= 6 GB / < 6 GB RAM-threshold default (boundary cases).
 *   - AC-57-3d: a model override wins over the RAM default.
 *   - AC-57-3e: the rollout gate — until the device-QA round PASSES, the
 *     default stays 1.7B on EVERY device (no force-flip).
 *   - AC-57-3f: the model-level indicator label.
 *   - AC-57-6d/AC-57-3: the resolved id flows through the UNCHANGED readiness
 *     + selection chain (planner/selection consume the same resolved id).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  isLlmPair,
  LLM_4B_DEVICE_QA_GATE_PASSED,
  LLM_4B_MIN_DEVICE_MEMORY_GB,
  LLM_MT_PACK_ID,
  LLM_MT_PACK_ID_1_7B,
  LLM_MT_PACK_ID_4B,
  requiredPackIdsForLlm,
  resolveLlmMtPackId,
  setLlmMtPackOverride,
} from '../src/models/packIds';
import { getDeviceMemoryGb, setDeviceMemorySource } from '../src/models/deviceMemory';
import { llmEngineLabel, llmModelLabel } from '../src/engines/context';
import { packsReadyOrOffline } from '../src/models/planner';
import { ModelStore } from '../src/models/store';
import { FakePackCache, sha256Hex } from './helpers';
import type { Lang, ModelPackDescriptor } from '../src/shared/types';

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../public/models/manifest.json', import.meta.url)), 'utf8'),
) as ModelPackDescriptor[];

const PINNED_4B_SHA = '7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5';
const PINNED_4B_BYTES = 2497280256;
const PINNED_1_7B_SHA = 'e0801cbda7e2f3fd00bea4d73b53b422b14b13aa130e778f6414b6b641920b7e';

afterEach(() => {
  setDeviceMemorySource(null); // never leak an injected RAM source across tests
  setLlmMtPackOverride(null);
});

describe('AC-57-1a: manifest pin', () => {
  it('carries the pinned llm-qwen3-4b-q4 entry (kind llm, de+vi, official Qwen URL, sha256 + bytes)', () => {
    const pack = manifest.find((p) => p.id === LLM_MT_PACK_ID_4B);
    expect(pack).toBeDefined();
    expect(pack!.kind).toBe('llm');
    expect(pack!.langs).toEqual(expect.arrayContaining(['de', 'vi']));
    expect(pack!.url).toBe('https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf');
    expect(pack!.sha256).toBe(PINNED_4B_SHA);
    expect(pack!.bytes).toBe(PINNED_4B_BYTES);
  });

  it('RETAINS the llm-qwen3-1.7b-q4 entry unchanged (low-RAM fallback + existing installs)', () => {
    const pack = manifest.find((p) => p.id === LLM_MT_PACK_ID_1_7B);
    expect(pack).toBeDefined();
    expect(pack!.kind).toBe('llm');
    expect(pack!.langs).toEqual(expect.arrayContaining(['de', 'vi']));
    expect(pack!.url).toBe(
      'https://huggingface.co/lmstudio-community/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf',
    );
    expect(pack!.sha256).toBe(PINNED_1_7B_SHA);
    expect(pack!.bytes).toBe(1282439328);
  });

  it('keeps the retired 0.6B entry (existing installs keep history, #49 precedent)', () => {
    expect(manifest.find((p) => p.id === 'llm-qwen3-0.6b-q4')).toBeDefined();
  });

  it('every sha256 in the manifest is a real 64-hex digest (pin convention, #46)', () => {
    for (const entry of manifest) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.sha256).not.toMatch(/^0+$/);
    }
  });
});

describe('AC-57-2a: packIds single source of truth', () => {
  it('LLM_MT_PACK_ID reads as the 4B pack id', () => {
    expect(LLM_MT_PACK_ID).toBe(LLM_MT_PACK_ID_4B);
    expect(LLM_MT_PACK_ID).toBe('llm-qwen3-4b-q4');
  });

  it('requiredPackIdsForLlm: tinyasr-<from> + exactly ONE resolved LLM pack, no Bergamot legs', () => {
    const gateOff = requiredPackIdsForLlm('de->vi'); // shipped default (gate off)
    expect(gateOff).toEqual(['tinyasr-de', LLM_MT_PACK_ID_1_7B]);
    expect(gateOff.filter((id) => id.startsWith('llm-'))).toHaveLength(1);
    expect(gateOff.some((id) => id.startsWith('bergamot-'))).toBe(false);
    expect(requiredPackIdsForLlm('vi->de')).toEqual(['tinyasr-vi', LLM_MT_PACK_ID_1_7B]);
  });

  it('requiredPackIdsForLlm resolves the 4B pack for a >= 6 GB device AFTER the gate', () => {
    expect(requiredPackIdsForLlm('de->vi', { deviceQaGatePassed: true, deviceMemoryGb: 6 })).toEqual([
      'tinyasr-de',
      LLM_MT_PACK_ID_4B,
    ]);
    expect(requiredPackIdsForLlm('vi->de', { deviceQaGatePassed: true, deviceMemoryGb: 6 })).toEqual([
      'tinyasr-vi',
      LLM_MT_PACK_ID_4B,
    ]);
  });

  it('isLlmPair is unchanged (exactly de<->vi)', () => {
    expect(isLlmPair('de->vi')).toBe(true);
    expect(isLlmPair('vi->de')).toBe(true);
    expect(isLlmPair('de->en')).toBe(false);
    expect(isLlmPair('en->de')).toBe(false);
  });

  it('AC-57-2b: no new model-specific constants beyond id/size/sha — the gate + threshold are the only new knobs', () => {
    expect(LLM_4B_MIN_DEVICE_MEMORY_GB).toBe(6);
    expect(typeof LLM_4B_DEVICE_QA_GATE_PASSED).toBe('boolean');
    expect(LLM_4B_DEVICE_QA_GATE_PASSED).toBe(false); // device-QA round has not passed
  });
});

describe('AC-57-3a: the deviceMemory seam', () => {
  it('returns null when the platform exposes no RAM (node/iOS Safari)', () => {
    expect(getDeviceMemoryGb()).toBeNull();
  });

  it('reads navigator.deviceMemory when present (Chromium/Android)', () => {
    const saved = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: { deviceMemory: 8 },
      configurable: true,
    });
    try {
      expect(getDeviceMemoryGb()).toBe(8);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: saved, configurable: true });
    }
  });

  it('an injected source wins (test/native-bridge seam) and can be reset', () => {
    setDeviceMemorySource(() => 6);
    expect(getDeviceMemoryGb()).toBe(6);
    setDeviceMemorySource(null);
    expect(getDeviceMemoryGb()).toBeNull();
  });

  it('garbage/invalid values read as unknown (null), never as a RAM verdict', () => {
    const saved = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: { deviceMemory: -3 },
      configurable: true,
    });
    try {
      expect(getDeviceMemoryGb()).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: saved, configurable: true });
    }
  });
});

describe('AC-57-3b/3c/3e: RAM-threshold default + rollout gate', () => {
  it('gate OFF: the default stays 1.7B on EVERY device — no force-flip past the QA round', () => {
    expect(resolveLlmMtPackId({ deviceMemoryGb: 8, deviceQaGatePassed: false })).toBe(LLM_MT_PACK_ID_1_7B);
    expect(resolveLlmMtPackId({ deviceMemoryGb: 16, deviceQaGatePassed: false })).toBe(LLM_MT_PACK_ID_1_7B);
    // the shipped module-level gate is OFF right now
    expect(resolveLlmMtPackId({ deviceMemoryGb: 16 })).toBe(LLM_MT_PACK_ID_1_7B);
  });

  it('gate ON, >= 6 GB -> 4B (boundary: exactly 6 GB)', () => {
    expect(resolveLlmMtPackId({ deviceMemoryGb: 6, deviceQaGatePassed: true })).toBe(LLM_MT_PACK_ID_4B);
    expect(resolveLlmMtPackId({ deviceMemoryGb: 6.5, deviceQaGatePassed: true })).toBe(LLM_MT_PACK_ID_4B);
    expect(resolveLlmMtPackId({ deviceMemoryGb: 8, deviceQaGatePassed: true })).toBe(LLM_MT_PACK_ID_4B);
  });

  it('gate ON, just below 6 GB -> 1.7B (low-RAM fallback rule)', () => {
    expect(resolveLlmMtPackId({ deviceMemoryGb: 5.99, deviceQaGatePassed: true })).toBe(LLM_MT_PACK_ID_1_7B);
    expect(resolveLlmMtPackId({ deviceMemoryGb: 4, deviceQaGatePassed: true })).toBe(LLM_MT_PACK_ID_1_7B);
    expect(resolveLlmMtPackId({ deviceMemoryGb: 0.5, deviceQaGatePassed: true })).toBe(LLM_MT_PACK_ID_1_7B);
  });

  it('unknown RAM -> conservative 1.7B default (never OOM a small device)', () => {
    expect(resolveLlmMtPackId({ deviceMemoryGb: null, deviceQaGatePassed: true })).toBe(LLM_MT_PACK_ID_1_7B);
    expect(resolveLlmMtPackId({ deviceMemoryGb: undefined, deviceQaGatePassed: true })).toBe(
      LLM_MT_PACK_ID_1_7B,
    );
    expect(resolveLlmMtPackId({ deviceQaGatePassed: true })).toBe(LLM_MT_PACK_ID_1_7B); // seam queried, node -> null
  });
});

describe('AC-57-3d: override wins over the RAM default', () => {
  it('an explicit override wins even on a low-RAM device with the gate off', () => {
    expect(
      resolveLlmMtPackId({ overridePackId: LLM_MT_PACK_ID_4B, deviceMemoryGb: 4, deviceQaGatePassed: false }),
    ).toBe(LLM_MT_PACK_ID_4B);
  });

  it('the session-scoped override seam feeds the resolution', () => {
    setLlmMtPackOverride(LLM_MT_PACK_ID_4B);
    expect(resolveLlmMtPackId()).toBe(LLM_MT_PACK_ID_4B); // opt-in even pre-gate (AC-57-5f)
    expect(requiredPackIdsForLlm('de->vi')).toEqual(['tinyasr-de', LLM_MT_PACK_ID_4B]);
    setLlmMtPackOverride(null);
    expect(resolveLlmMtPackId()).toBe(LLM_MT_PACK_ID_1_7B); // back to the gated default
  });

  it('the override can also pin the 1.7B pack on a big-RAM post-gate device', () => {
    expect(
      resolveLlmMtPackId({ overridePackId: LLM_MT_PACK_ID_1_7B, deviceMemoryGb: 8, deviceQaGatePassed: true }),
    ).toBe(LLM_MT_PACK_ID_1_7B);
  });
});

describe('AC-57-3f: model-level indicator', () => {
  it('llmModelLabel maps the pack ids to short model names', () => {
    expect(llmModelLabel(LLM_MT_PACK_ID_4B)).toBe('Qwen3 4B');
    expect(llmModelLabel(LLM_MT_PACK_ID_1_7B)).toBe('Qwen3 1.7B');
  });

  it('LLM engine kinds surface the ACTIVE model; fallback labels stay byte-identical', () => {
    setLlmMtPackOverride(LLM_MT_PACK_ID_4B);
    expect(llmEngineLabel('llm-webgpu')).toBe('LLM · WebGPU · Qwen3 4B');
    expect(llmEngineLabel('llm-native')).toBe('LLM · Native · Qwen3 4B');
    setLlmMtPackOverride(null);
    expect(llmEngineLabel('llm-cpu')).toBe('LLM · CPU · Qwen3 1.7B');
    // the model-agnostic Apple bridge keeps its bare label
    expect(llmEngineLabel('native')).toBe('Apple · Native');
  });
});

describe('AC-57-3 + AC-57-6d: resolved id flows through the UNCHANGED readiness chain', () => {
  const bytesOf = (id: string) => new TextEncoder().encode(`bytes-of-${id}`);
  const descriptor = (id: string, bytes: Uint8Array): ModelPackDescriptor => ({
    id,
    kind: 'llm',
    langs: ['de', 'vi'] as Lang[],
    url: `https://releases.test/${id}`,
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
  });

  async function storeWithLlm(id: string): Promise<ModelStore> {
    const cache = new FakePackCache();
    const bytes = bytesOf(id);
    const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, downloader).install(descriptor(id, bytes));
    return new ModelStore(cache);
  }

  it('gate OFF (shipped): a cached 1.7B pack keeps the de<->vi LLM set ready', async () => {
    const store = await storeWithLlm(LLM_MT_PACK_ID_1_7B);
    // tinyasr-de is missing — only the LLM pack must NOT be reported missing
    expect(await packsReadyOrOffline(store, 'de->vi', { llm: true })).toEqual({
      ready: false,
      missing: ['tinyasr-de'],
    });
  });

  it('gate ON + 6 GB: readiness now requires the 4B pack (the flip is real, not cosmetic)', async () => {
    const postGate = { deviceQaGatePassed: true, deviceMemoryGb: 6 };
    const store17 = await storeWithLlm(LLM_MT_PACK_ID_1_7B);
    expect(await packsReadyOrOffline(store17, 'de->vi', { llm: postGate })).toEqual({
      ready: false,
      missing: ['tinyasr-de', LLM_MT_PACK_ID_4B], // 1.7B alone no longer satisfies the set
    });
    const store4b = await storeWithLlm(LLM_MT_PACK_ID_4B);
    expect(await packsReadyOrOffline(store4b, 'de->vi', { llm: postGate })).toEqual({
      ready: false,
      missing: ['tinyasr-de'],
    });
  });

  it('the 4B pack is available pre-gate ONLY through the override (opt-in, AC-57-5f)', async () => {
    setLlmMtPackOverride(LLM_MT_PACK_ID_4B);
    const store = await storeWithLlm(LLM_MT_PACK_ID_4B);
    expect(await packsReadyOrOffline(store, 'de->vi', { llm: true })).toEqual({
      ready: false,
      missing: ['tinyasr-de'],
    });
  });
});
