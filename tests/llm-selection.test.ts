/**
 * Issue #44 — selection chain, engine-context wiring, packaging + offline
 * (AC-LLM-5..10). All LLM runtimes are scripted; the model pipeline itself is
 * the real ModelStore/cache machinery.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createEngineContext,
  LLM_ENGINE_LABELS,
} from '../src/engines/context';
import { httpLlmRuntimeProbe, selectEngineMode, webGpuProbe } from '../src/engines/selection';
import { packsReadyOrOffline } from '../src/models/planner';
import { translateWithTimings } from '../src/mt/translator';
import { isLlmPair, resolveLlmMtPackId, requiredPackIds, requiredPackIdsForLlm } from '../src/models/packIds';
// Issue #57: the runtime chain exercises the RESOLVED LLM pack (rollout
// gate off -> llm-qwen3-1.7b-q4; the #57 RAM-threshold/override matrix
// lives in llm-pack-selection.test.ts).
const RESOLVED_LLM_MT_PACK_ID = resolveLlmMtPackId();
import { ModelStore } from '../src/models/store';
import { packFiles } from '../src/models/packArchive';
import type { MtWorkerLike, MtWorkerOutMsg } from '../src/mt/real';
import { FakePackCache, sha256Hex } from './helpers';
import type { Lang, ModelPackDescriptor } from '../src/shared/types';
import type { LlmRuntime, LlmGenerateRequest } from '../src/mt/llm/runtime';

function descriptor(id: string, bytes: Uint8Array, kind: ModelPackDescriptor['kind'], langs: Lang[]): ModelPackDescriptor {
  return { id, kind, langs, url: `https://releases.test/${id}`, sha256: sha256Hex(bytes), bytes: bytes.byteLength };
}

/** Seeds packs through the real install path (checksum-verified). */
async function storeWith(entries: Array<[string, Uint8Array, ModelPackDescriptor['kind'], Lang[]]>): Promise<ModelStore> {
  const cache = new FakePackCache();
  for (const [id, bytes, kind, langs] of entries) {
    const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, downloader).install(descriptor(id, bytes, kind, langs));
  }
  return new ModelStore(cache);
}

const bytesOf = (id: string) => new TextEncoder().encode(`bytes-of-${id}`);
/** Bergamot packs are BTPK containers (unpacked by the engine). */
const bergamotPack = (id: string) =>
  packFiles([
    { name: 'model.bin', bytes: new TextEncoder().encode(`model-of-${id}`) },
    { name: 'lex.bin', bytes: new TextEncoder().encode(`lex-of-${id}`) },
    { name: 'vocab.spm', bytes: new TextEncoder().encode(`vocab-of-${id}`) },
  ]);

/** Fake Bergamot worker: replies ready/loaded/result like the real one. */
class FakeMtWorker implements MtWorkerLike {
  sent: Array<Record<string, unknown> & { type: string; id?: number }> = [];
  terminated = false;
  onmessage: ((ev: MessageEvent<MtWorkerOutMsg>) => void) | null = null;

  postMessage(msg: unknown): void {
    const m = msg as Record<string, unknown> & { type: string; id?: number };
    this.sent.push(m);
    const reply = (data: Record<string, unknown>) =>
      this.onmessage?.({ data: { ...data, id: m.id } } as MessageEvent);
    switch (m.type) {
      case 'init':
        reply({ type: 'ready' });
        break;
      case 'load':
        reply({ type: 'loaded', key: m.key });
        break;
      case 'translate':
        reply({ type: 'result', text: `[${String(m.key)}] ${String(m.text)}` });
        break;
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

const fakeMtWorkerFactory = () => new FakeMtWorker() as MtWorkerLike;
const probeTrue = async () => true;
const probeFalse = async () => false;

const llmPacks = (): Array<[string, Uint8Array, ModelPackDescriptor['kind'], Lang[]]> => [
  ['tinyasr-de', bytesOf('tinyasr-de'), 'asr', ['de']],
  [RESOLVED_LLM_MT_PACK_ID, bytesOf(RESOLVED_LLM_MT_PACK_ID), 'llm', ['de', 'vi']],
];
const bergamotPivotPacks = (): Array<[string, Uint8Array, ModelPackDescriptor['kind'], Lang[]]> => [
  ['bergamot-de-en', bergamotPack('bergamot-de-en'), 'mt', ['de', 'en']],
  ['bergamot-en-vi', bergamotPack('bergamot-en-vi'), 'mt', ['de', 'en']],
];

describe('pack-id derivation (AC-LLM-6)', () => {
  it('requiredPackIdsForLlm: tinyasr-<from> + ONE LLM pack — no Bergamot pivot legs', () => {
    expect(requiredPackIdsForLlm('de->vi')).toEqual(['tinyasr-de', RESOLVED_LLM_MT_PACK_ID]);
    expect(requiredPackIdsForLlm('vi->de')).toEqual(['tinyasr-vi', RESOLVED_LLM_MT_PACK_ID]);
    // the LLM pack serves BOTH directions
    expect(requiredPackIdsForLlm('vi->de')).toContain(requiredPackIdsForLlm('de->vi')[1]);
  });

  it('requiredPackIds (base set) is UNCHANGED for all pairs (non-regression)', () => {
    expect(requiredPackIds('de->en')).toEqual(['tinyasr-de', 'bergamot-de-en']);
    expect(requiredPackIds('de->vi')).toEqual(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi']);
    expect(requiredPackIds('vi->de')).toEqual(['tinyasr-vi', 'bergamot-vi-en', 'bergamot-en-de']);
  });

  it('isLlmPair: exactly the de<->vi pairs', () => {
    expect(isLlmPair('de->vi')).toBe(true);
    expect(isLlmPair('vi->de')).toBe(true);
    expect(isLlmPair('de->en')).toBe(false);
    expect(isLlmPair('en->de')).toBe(false);
  });
});

describe('selectEngineMode — LLM chain (AC-LLM-5/6/7)', () => {
  it('WebGPU probe passing + LLM pack cached -> llm-webgpu, no bergamot legs required', async () => {
    const store = await storeWith(llmPacks()); // NO bergamot packs installed
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeFalse, // bergamot assets not even reachable
      preferLlm: true,
      probeWebGpu: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-webgpu' });
  });

  it('vi->de picks the LLM path too (same pack, AC-LLM-5)', async () => {
    const store = await storeWith([
      ['tinyasr-vi', bytesOf('tinyasr-vi'), 'asr', ['vi']],
      [RESOLVED_LLM_MT_PACK_ID, bytesOf(RESOLVED_LLM_MT_PACK_ID), 'llm', ['de', 'vi']],
    ]);
    const result = await selectEngineMode(store, 'vi->de', {
      probeRuntime: probeFalse,
      preferLlm: true,
      probeWebGpu: probeFalse,
      probeLlmRuntime: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-cpu' });
  });

  it('WebGPU probe failing -> LLM CPU fallback (AC-LLM-5/13)', async () => {
    const store = await storeWith(llmPacks());
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeWebGpu: probeFalse,
      probeLlmRuntime: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-cpu' });
  });

  it('corrupt LLM pack -> visible Bergamot fallback path (AC-LLM-7)', async () => {
    const cache = new FakePackCache();
    for (const [id, bytes, kind, langs] of llmPacks().concat(bergamotPivotPacks())) {
      const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
      await new ModelStore(cache, downloader).install(descriptor(id, bytes, kind, langs));
    }
    await cache.put(`pack:${RESOLVED_LLM_MT_PACK_ID}`, new TextEncoder().encode('flipped bits!!'));
    const store = new ModelStore(cache);
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeWebGpu: probeTrue,
    });
    // LLM unusable -> falls through to the unchanged Bergamot selection.
    expect(result).toEqual({ mode: 'real', missingPacks: [] });
    expect(result.mtEngine).toBeUndefined();
  });

  it('LLM pack missing -> unchanged legacy selection (bergamot legs / mock)', async () => {
    const store = await storeWith(bergamotPivotPacks().concat([['tinyasr-de', bytesOf('tinyasr-de'), 'asr', ['de']]]));
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeWebGpu: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [] });
    expect(result.mtEngine).toBeUndefined();

    const empty = await selectEngineMode(await storeWith([]), 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeWebGpu: probeTrue,
    });
    expect(empty.mode).toBe('mock');
    expect(empty.missingPacks).toEqual(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi']);
  });

  it('preferLlm never affects en pairs (Bergamot keeps them, AC non-regression)', async () => {
    const store = await storeWith([['tinyasr-de', bytesOf('tinyasr-de'), 'asr', ['de']], ['bergamot-de-en', bytesOf('bergamot-de-en'), 'mt', ['de', 'en']]]);
    const result = await selectEngineMode(store, 'de->en', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeWebGpu: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [] });
    expect(result.mtEngine).toBeUndefined();
  });
});

describe('packsReadyOrOffline — LLM set (AC-LLM-6/10)', () => {
  it('ready with ONLY tinyasr + LLM pack cached (no bergamot legs)', async () => {
    const store = await storeWith(llmPacks());
    expect(await packsReadyOrOffline(store, 'de->vi', { llm: true })).toEqual({ ready: true, missing: [] });
  });

  it('missing LLM pack reported; base set still checks pivot legs', async () => {
    const store = await storeWith([['tinyasr-de', bytesOf('tinyasr-de'), 'asr', ['de']]]);
    expect(await packsReadyOrOffline(store, 'de->vi', { llm: true })).toEqual({
      ready: false,
      missing: [RESOLVED_LLM_MT_PACK_ID],
    });
    expect((await packsReadyOrOffline(store, 'de->vi')).missing).toEqual([
      'bergamot-de-en',
      'bergamot-en-vi',
    ]);
  });
});

describe('engine context — LLM routing (AC-LLM-5/6/7 + switch hygiene)', () => {
  const scriptedRuntimeFactory = (runtime: LlmRuntime) => async () => runtime;

  it('healthy LLM session: Bergamot worker is NOT booted (AC-LLM-6)', async () => {
    const store = await storeWith(llmPacks());
    const runtime = new ScriptedRuntime();
    let bergamotWorkers = 0;
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'llm-webgpu',
      createLlmRuntime: scriptedRuntimeFactory(runtime),
      createMtWorker: () => {
        bergamotWorkers += 1;
        return { postMessage: () => undefined, onmessage: null, terminate: () => undefined };
      },
      runtime: { tinyasrWasm: '/wasm/tinyasr.wasm', bergamotWasm: '/wasm/bergamot-translator-worker.wasm' },
    });
    const mt = await ctx.getMt('de->vi');
    // context line echoed + final-sentence translation last (strip contract)
    expect(await mt.translate('Erfreulich.\nSehr gut.', 'de', 'vi')).toBe(
      'Erfreulich.\nvi translation:Sehr gut.',
    );
    expect(bergamotWorkers).toBe(0);
    ctx.dispose();
    expect(runtime.disposed).toBe(1);
  });

  it('LLM failure -> VISIBLE fallback: banner reason + indicator "Bergamot" (AC-LLM-7)', async () => {
    const store = await storeWith(llmPacks().concat(bergamotPivotPacks()));
    const runtime = new ScriptedRuntime();
    runtime.loadBehavior = 'fail';
    const labels: string[] = [];
    const errors: string[] = [];
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'llm-webgpu',
      createLlmRuntime: scriptedRuntimeFactory(runtime),
      onMtEngineChange: (label) => labels.push(label),
      onEngineError: (message) => errors.push(message),
      createMtWorker: fakeMtWorkerFactory,
      runtime: { tinyasrWasm: '/wasm/tinyasr.wasm', bergamotWasm: '/wasm/bergamot-translator-worker.wasm' },
    });
    const mt = await ctx.getMt('de->vi'); // loadPair fails -> falls back inside
    expect(labels).toEqual(['Bergamot']);
    // The LLM chain runs first; its scripted-runtime failure surfaces the
    // LLM banner directly (AC-LLM-7).
    expect(errors[0]).toContain('LLM translation unavailable');
    expect(errors[0]).toContain('GPU device lost');
    // The failing operation was retried on Bergamot and SUCCEEDS — with the
    // unchanged #43 English pivot (two legs, de->en->vi).
    const result = await translateWithTimings(mt, 'Hallo.', 'de', 'vi');
    expect(result.passes.map((p) => `${p.from}->${p.to}`)).toEqual(['de->en', 'en->vi']);
    expect(result.text).toContain('Hallo.');
    ctx.dispose();
  });

  it('hot pair switch de->vi -> en->de disposes the LLM runtime, then back recreates it', async () => {
    const store = await storeWith(
      llmPacks().concat([
        ['bergamot-de-en', bergamotPack('bergamot-de-en'), 'mt', ['de', 'en']],
        ['bergamot-en-de', bergamotPack('bergamot-en-de'), 'mt', ['de', 'en']],
        ['tinyasr-en', bytesOf('tinyasr-en'), 'asr', ['en']],
      ]),
    );
    const runtime = new ScriptedRuntime();
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'llm-webgpu',
      createLlmRuntime: scriptedRuntimeFactory(runtime),
      createMtWorker: fakeMtWorkerFactory,
      runtime: { tinyasrWasm: '/wasm/tinyasr.wasm', bergamotWasm: '/wasm/bergamot-translator-worker.wasm' },
    });
    await ctx.getMt('de->vi');
    expect(runtime.loadCalls).toBe(1);
    await ctx.getMt('en->de'); // en pair -> LLM runtime dropped (no leak)
    expect(runtime.disposed).toBe(1);
    await ctx.getMt('de->vi'); // back -> LLM engine rebuilt
    expect(runtime.loadCalls).toBe(2);
    ctx.dispose();
    expect(runtime.disposed).toBe(2);
  });

  it('engine labels expose the indicator copy (AC-LLM-5/13)', () => {
    expect(LLM_ENGINE_LABELS['llm-webgpu']).toBe('LLM · WebGPU');
    expect(LLM_ENGINE_LABELS['llm-cpu']).toBe('LLM · CPU');
  });

  it('probeWebGpu: false without navigator.gpu, true when an adapter is granted', async () => {
    const g = globalThis as { navigator?: unknown };
    const saved = g.navigator;
    // no gpu
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    expect(await webGpuProbe()).toBe(false);
    // adapter granted
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: { requestAdapter: async () => ({}) } },
      configurable: true,
    });
    expect(await webGpuProbe()).toBe(true);
    // adapter request fails
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: { requestAdapter: async () => null } },
      configurable: true,
    });
    expect(await webGpuProbe()).toBe(false);
    Object.defineProperty(globalThis, 'navigator', { value: saved, configurable: true });
  });

  it('httpLlmRuntimeProbe: false when an LLM wasm asset is missing (404)', async () => {
    let calls = 0;
    const fetchFn = (async (input: RequestInfo | URL) => {
      calls += 1;
      if (String(input).includes('wllama-compat')) return new Response(null, { status: 404 });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    expect(await httpLlmRuntimeProbe(fetchFn)()).toBe(false);
    expect(calls).toBe(2);
  });
});

describe('manifest + ModelStore packaging (AC-LLM-9)', () => {
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(new URL('../public/models/manifest.json', import.meta.url)), 'utf8'),
  ) as ModelPackDescriptor[];

  it('manifest contains the llm-qwen3-1.7b-q4 entry with real coordinates', () => {
    const pack = manifest.find((p) => p.id === RESOLVED_LLM_MT_PACK_ID);
    expect(pack).toBeDefined();
    expect(pack!.kind).toBe('llm');
    expect(pack!.langs).toEqual(expect.arrayContaining(['de', 'vi']));
    // official lmstudio-community Qwen3-1.7B Q4_K_M GGUF (~1.3 GB; #49 rework
    // round 3 switched from Qwen3-0.6B — 10/10 vs 2/10 on the quality battery)
    expect(pack!.bytes).toBeGreaterThan(1_200_000_000);
    expect(pack!.bytes).toBeLessThan(1_400_000_000);
    expect(pack!.url).toBe(
      'https://huggingface.co/lmstudio-community/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf',
    );
    expect(pack!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pack!.sha256).not.toMatch(/^0+$/);
    // coordinator-verified checksum of the shipped artifact
    expect(pack!.sha256).toBe(
      'e0801cbda7e2f3fd00bea4d73b53b422b14b13aa130e778f6414b6b641920b7e',
    );
    // the retired 0.6B entry stays resolvable for existing installs
    expect(manifest.find((p) => p.id === 'llm-qwen3-0.6b-q4')).toBeDefined();
  });

  it('the LLM pack installs/loads through the UNCHANGED ModelStore pipeline', async () => {
    const bytes = bytesOf(RESOLVED_LLM_MT_PACK_ID);
    const pack = { ...descriptor(RESOLVED_LLM_MT_PACK_ID, bytes, 'llm', ['de', 'vi']) };
    const cache = new FakePackCache();
    const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    const store = new ModelStore(cache, downloader);
    await store.install(pack);
    expect(await store.load(RESOLVED_LLM_MT_PACK_ID)).toEqual(bytes); // checksum-verified read
    // Corrupt entry -> load throws (evicted); selection treats it as missing.
    await cache.put(`pack:${RESOLVED_LLM_MT_PACK_ID}`, new TextEncoder().encode('corrupt'));
    await expect(store.load(RESOLVED_LLM_MT_PACK_ID)).rejects.toThrow();
  });
});

describe('offline start (AC-LLM-10)', () => {
  it('cached LLM pair starts with ZERO network calls (selection + engine)', async () => {
    let fetchCalls = 0;
    const fetchFn = (async () => {
      fetchCalls += 1;
      throw new TypeError('offline');
    }) as unknown as typeof fetch;
    const store = await storeWith(llmPacks());
    // cache-first readiness: no manifest fetch
    expect(await packsReadyOrOffline(store, 'de->vi', { llm: true })).toEqual({ ready: true, missing: [] });
    // selection with a granted WebGPU probe: no HEAD probes needed either
    const selection = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeWebGpu: probeTrue,
      probeLlmRuntime: httpLlmRuntimeProbe(fetchFn),
    });
    expect(selection).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-webgpu' });
    // engine loads from the cache bytes only
    const runtime = new ScriptedRuntime();
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'llm-webgpu',
      createLlmRuntime: async () => runtime,
      runtime: { tinyasrWasm: '/wasm/tinyasr.wasm', bergamotWasm: '/wasm/bergamot-translator-worker.wasm' },
    });
    await ctx.getMt('de->vi');
    expect(runtime.loadCalls).toBe(1);
    expect(fetchCalls).toBe(0);
    ctx.dispose();
  });
});

/** Scripted runtime shared by the context tests (small inline fake). */
class ScriptedRuntime implements LlmRuntime {
  kind: 'webgpu' | 'cpu' = 'webgpu';
  loadCalls = 0;
  disposed = 0;
  loadBehavior: 'ok' | 'fail' = 'ok';

  async load(): Promise<void> {
    this.loadCalls += 1;
    if (this.loadBehavior === 'fail') throw new Error('GPU device lost');
  }
  async generate(request: LlmGenerateRequest): Promise<string> {
    const sentence = request.user.split('\n').pop() ?? '';
    return `vi translation:${sentence}`;
  }
  dispose(): void {
    this.disposed += 1;
  }
}
