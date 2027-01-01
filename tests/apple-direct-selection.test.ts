/**
 * Issue #73 — the Apple-native bridge as a first-class de->vi path when the
 * LLM flag is OFF (and whenever the LLM pack is unavailable).
 *
 * Bug: with `llm-mt.v1` = off, the pair-switch gate hard-required the two
 * Bergamot pivot legs for de<->vi even though the packless Apple
 * TranslationBridge serves the pair directly — the user was locked out of
 * their preferred engine. Fix: the pivot legs are OPTIONAL (#67 skip
 * semantics) for de<->vi; en<->de pairs keep the full hard requirement.
 *
 * All headless: real ModelStore/cache machinery, injected probes/bridges.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { selectEngineMode, type SelectEngineOptions } from '../src/engines/selection';
import { createEngineContext } from '../src/engines/context';
import { ensureModelsForPair } from '../src/app/modelGate';
import { hotSwitchPair, type PairSwitchDeps } from '../src/app/pairSwitch';
import { ModelStore } from '../src/models/store';
import { isLlmPair, requiredPackIds } from '../src/models/packIds';
import { translateWithTimings } from '../src/mt/translator';
import { setNativeBridgeForTests } from '../src/mt/native/nativeEngine';
import { FakePackCache, sha256Hex } from './helpers';
import type { MtWorkerLike, MtWorkerOutMsg } from '../src/mt/real';
import type { Lang, ModelPackDescriptor, LangPair } from '../src/shared/types';
import { packFiles } from '../src/models/packArchive';

const bytesOf = (id: string) => new TextEncoder().encode(`bytes-of-${id}`);
/** Bergamot packs are BTPK containers (unpacked by the engine). */
const bergamotPack = (id: string) =>
  packFiles([
    { name: 'model.bin', bytes: new TextEncoder().encode(`model-of-${id}`) },
    { name: 'lex.bin', bytes: new TextEncoder().encode(`lex-of-${id}`) },
    { name: 'vocab.spm', bytes: new TextEncoder().encode(`vocab-of-${id}`) },
  ]);

function descriptor(id: string): ModelPackDescriptor {
  const isBergamot = id.startsWith('bergamot-');
  const bytes = isBergamot ? bergamotPack(id) : bytesOf(id);
  const langs: Lang[] = isBergamot ? ['de', 'en'] : [id.replace('tinyasr-', '') as Lang];
  return {
    id,
    kind: id.startsWith('tinyasr') ? 'asr' : 'mt',
    langs,
    url: `https://releases.test/${id}`,
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
  };
}

/** Real-install seeding over a fake cache (checksum-verified, no network). */
async function storeWith(ids: string[], corrupt?: string): Promise<{ store: ModelStore; downloads: string[] }> {
  const cache = new FakePackCache();
  const downloads: string[] = [];
  for (const id of ids) {
    const dl = {
      download: async (url: string) => {
        const packId = url.split('/').pop() ?? url;
        downloads.push(packId);
        return packId.startsWith('bergamot-') ? bergamotPack(packId) : bytesOf(packId);
      },
    } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, dl).install(descriptor(id));
  }
  if (corrupt) await cache.put(`pack:${corrupt}`, new TextEncoder().encode('flipped bits!!'));
  return { store: new ModelStore(cache), downloads };
}

const probeTrue = async () => true;
const probeFalse = async () => false;
const runtimeAssets = { tinyasrWasm: '/wasm/tinyasr.wasm', bergamotWasm: '/wasm/bergamot-translator-worker.wasm' };

/** App-equivalent gate deps: de<->vi requires ONLY the ASR pack (#73). */
const appPackIds = (pair: LangPair): string[] => (isLlmPair(pair) ? [`tinyasr-${pair.split('->')[0]}`] : requiredPackIds(pair));

/** Issue #73 flag-off selection options (preferLlm: false = flag off). */
const flagOff = (over: Partial<SelectEngineOptions> = {}): SelectEngineOptions => ({
  probeRuntime: probeTrue,
  preferLlm: false,
  ...over,
});

describe('selectEngineMode — Apple-direct de<->vi with the LLM flag OFF (#73)', () => {
  it('AC-1: flag-off de->vi, legs missing, Apple bridge available -> REAL native selection, NO mock', async () => {
    const { store } = await storeWith(['tinyasr-de']); // NO pivot legs anywhere
    const result = await selectEngineMode(store, 'de->vi', flagOff({ probeNative: probeTrue }));
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'native' });
  });

  it('AC-1 (zero downloads): the gate installs nothing and fetches nothing — packs a viable engine does not need are never attempted', async () => {
    const { store, downloads } = await storeWith(['tinyasr-de']);
    const fetchCalls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      throw new TypeError('network must not be touched');
    }) as unknown as typeof fetch;
    const result = await ensureModelsForPair(
      { store, fetchFn, packIds: appPackIds },
      'de->vi',
    );
    expect(result).toEqual({ ok: true, offline: false, error: null });
    expect(downloads).toEqual(['tinyasr-de']); // the seed install only — ZERO downloader calls during the gate
    expect(fetchCalls).toEqual([]); // zero manifest fetches (fully cached required set)
  });

  it('AC-2 (mirror): flag-off vi->de, legs missing, Apple bridge available -> REAL native selection', async () => {
    const { store } = await storeWith(['tinyasr-vi']);
    const result = await selectEngineMode(store, 'vi->de', flagOff({ probeNative: probeTrue }));
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'native' });
  });

  it('AC-3: legs BOTH cached -> the Bergamot pivot stays the engine (mtEngine unset), Apple not preferred', async () => {
    const { store } = await storeWith(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi']);
    const result = await selectEngineMode(store, 'de->vi', flagOff({ probeNative: probeTrue }));
    expect(result).toEqual({ mode: 'real', missingPacks: [] });
    expect(result.mtEngine).toBeUndefined();
  });

  it('AC-3 (mirror): vi->de with both legs cached -> Bergamot pivot (unchanged)', async () => {
    const { store } = await storeWith(['tinyasr-vi', 'bergamot-vi-en', 'bergamot-en-de']);
    const result = await selectEngineMode(store, 'vi->de', flagOff({ probeNative: probeTrue }));
    expect(result).toEqual({ mode: 'real', missingPacks: [] });
    expect(result.mtEngine).toBeUndefined();
  });

  it('AC-3 (one leg missing -> skip, no download): a HALF-cached pivot still lands on the Apple bridge', async () => {
    const { store, downloads } = await storeWith(['tinyasr-de', 'bergamot-de-en']);
    const result = await selectEngineMode(store, 'de->vi', flagOff({ probeNative: probeTrue }));
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'native' });
    expect(downloads).toEqual(['tinyasr-de', 'bergamot-de-en']); // the seed installs — no download attempt for the missing leg
  });

  it('AC-3 (corrupt leg counts as missing -> Apple bridge, no error thrown)', async () => {
    const { store } = await storeWith(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi'], 'bergamot-en-vi');
    const result = await selectEngineMode(store, 'de->vi', flagOff({ probeNative: probeTrue }));
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'native' });
  });

  it('AC-3 (no viable packless engine): Apple bridge UNAVAILABLE -> the legacy hard fail stands (mock + missing legs)', async () => {
    const { store } = await storeWith(['tinyasr-de']);
    const result = await selectEngineMode(store, 'de->vi', flagOff({ probeNative: probeFalse }));
    expect(result.mode).toBe('mock');
    expect(result.missingPacks).toEqual(['bergamot-de-en', 'bergamot-en-vi']);
  });

  it('AC-3 (missing ASR pack): reported alone when the Apple bridge is up (the gate downloads exactly that)', async () => {
    const { store } = await storeWith(['bergamot-de-en', 'bergamot-en-vi']);
    const result = await selectEngineMode(store, 'de->vi', flagOff({ probeNative: probeTrue }));
    expect(result).toEqual({ mode: 'mock', missingPacks: ['tinyasr-de'] });
  });

  it('AC-4 (non-regression): en->de keeps the FULL hard requirement — no Apple rescue, packs still required', async () => {
    const { store } = await storeWith(['tinyasr-en']);
    const result = await selectEngineMode(store, 'en->de', flagOff({ probeNative: probeTrue }));
    expect(result).toEqual({ mode: 'mock', missingPacks: ['bergamot-en-de'] });
    const cached = await storeWith(['tinyasr-en', 'bergamot-en-de']);
    expect(await selectEngineMode(cached.store, 'en->de', flagOff({ probeNative: probeTrue }))).toEqual({
      mode: 'real',
      missingPacks: [],
    });
  });
});

describe('hotSwitchPair — flag-off de->vi switch succeeds via the Apple bridge (#73)', () => {
  function deps(h: Awaited<ReturnType<typeof storeWith>>, rec: { calls: string[]; errors: string[]; rebuilt?: unknown }): PairSwitchDeps {
    return {
      ensureModels: async (pair) => {
        rec.calls.push('ensure');
        try {
          await ensureModelsForPair({ store: h.store, packIds: appPackIds }, pair);
          return { ok: true, error: null };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      selectMode: async (pair) => {
        rec.calls.push('select');
        return selectEngineMode(h.store, pair, flagOff({ probeNative: probeTrue }));
      },
      currentMode: 'real',
      rebuildContext: (mode, selection) => {
        rec.calls.push(`rebuild:${mode}`);
        rec.rebuilt = selection;
      },
      applySwitch: async (next) => {
        rec.calls.push(`apply:${next}`);
      },
      reportError: (message) => {
        rec.errors.push(message);
        rec.calls.push('error');
      },
    };
  }

  it('switch to de->vi with legs missing SUCCEEDS: no download attempt, context rebuilt on the Apple bridge', async () => {
    const h = await storeWith(['tinyasr-de']);
    const rec: { calls: string[]; errors: string[]; rebuilt?: unknown } = { calls: [], errors: [] };
    const ok = await hotSwitchPair(deps(h, rec), 'de->vi', 'de->en');
    expect(ok).toBe(true);
    expect(rec.calls).toEqual(['ensure', 'select', 'rebuild:real', 'apply:de->vi']);
    expect(rec.errors).toEqual([]);
    expect(rec.rebuilt).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'native' });
    expect(h.downloads).toEqual(['tinyasr-de']); // seed install only — zero downloader calls during the switch
  });

  it('switch with BOTH legs cached applies with NO context rebuild (Bergamot context kept)', async () => {
    const h = await storeWith(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi']);
    const rec: { calls: string[]; errors: string[]; rebuilt?: unknown } = { calls: [], errors: [] };
    const ok = await hotSwitchPair(deps(h, rec), 'de->vi', 'de->en');
    expect(ok).toBe(true);
    expect(rec.calls).toEqual(['ensure', 'select', 'apply:de->vi']); // no rebuild: same Bergamot routing
    expect(rec.rebuilt).toBeUndefined();
  });
});

describe('engine context — the flag-off Apple-direct chain (#73 + #67/#65 semantics)', () => {
  beforeEach(() => {
    setNativeBridgeForTests(undefined);
  });

  /** Fake Bergamot worker: replies ready/loaded/result like the real one. */
  class FakeMtWorker implements MtWorkerLike {
    onmessage: ((ev: MessageEvent<MtWorkerOutMsg>) => void) | null = null;
    postMessage(msg: unknown): void {
      const m = msg as Record<string, unknown> & { type: string; id?: number };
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
      /* nothing */
    }
  }

  function fakeBridge(opts: { supported?: boolean; output: string | Error }) {
    return {
      async isSupported(): Promise<{ supported: boolean }> {
        return { supported: opts.supported ?? true };
      },
      async translate(_req: { text: string }): Promise<{ text: string }> {
        if (opts.output instanceof Error) throw opts.output;
        return { text: opts.output };
      },
    };
  }

  it('the Apple bridge is PRIMARY and serves de->vi DIRECTLY — one pass, no LLM runtime ever booted', async () => {
    let llmRuntimeBoots = 0;
    const labels: string[] = [];
    const errors: string[] = [];
    setNativeBridgeForTests(fakeBridge({ output: 'Xin chào thế giới' }));
    const { store } = await storeWith(['tinyasr-de']); // legs missing — the #73 scenario
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'native',
      llmMtEnabled: false, // #73 flag-off: the LLM runtimes must never boot
      createLlmRuntime: async () => {
        llmRuntimeBoots += 1;
        throw new Error('LLM runtime must NEVER boot in the flag-off Apple-direct chain');
      },
      onMtEngineChange: (label) => labels.push(label),
      onEngineError: (message) => errors.push(message),
      createMtWorker: () => new FakeMtWorker(),
      runtime: runtimeAssets,
    });
    const mt = await ctx.getMt('de->vi');
    const result = await translateWithTimings(mt, 'Hallo.', 'de', 'vi');
    expect(result.text).toBe('Xin chào thế giới');
    expect(result.passes).toEqual([{ from: 'de', to: 'vi', ms: expect.any(Number) }]); // direct, no English pivot
    expect(llmRuntimeBoots).toBe(0);
    // #65 honest badge: the engine actually translating announces itself.
    expect(labels).toEqual(['Apple · Native']);
    expect(errors).toEqual([]);
    ctx.dispose();
  });

  it('Apple bridge failure -> VISIBLE Bergamot fallback (label + banner); the #43 pivot serves on the fallback', async () => {
    const labels: string[] = [];
    const errors: string[] = [];
    // Boot-time failure (the #67 engagement point): the bridge reports
    // unsupported at loadPair — the fallback is lazily built, loadPair'd and
    // the op retried there (same semantics as the LLM -> Bergamot chain).
    setNativeBridgeForTests(fakeBridge({ supported: false, output: 'unused' }));
    const { store } = await storeWith(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi']);
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'native',
      llmMtEnabled: false, // #73 flag-off: the LLM runtimes must never boot
      createLlmRuntime: async () => {
        throw new Error('LLM runtime must NEVER boot in the flag-off Apple-direct chain');
      },
      onMtEngineChange: (label) => labels.push(label),
      onEngineError: (message) => errors.push(message),
      createMtWorker: () => new FakeMtWorker(),
      runtime: runtimeAssets,
    });
    const mt = await ctx.getMt('de->vi');
    const result = await translateWithTimings(mt, 'Hallo.', 'de', 'vi');
    expect(result.passes.map((p) => `${p.from}->${p.to}`)).toEqual(['de->en', 'en->vi']); // #43 pivot on the fallback
    expect(labels).toEqual(['Bergamot']);
    expect(errors[0]).toContain('Apple bridge unavailable');
    ctx.dispose();
  });
});
