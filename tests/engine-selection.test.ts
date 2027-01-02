// Engine selection (issue #2): real WASM engines when packs are installed and
// the runtimes are present; mocks in demo mode, when packs are missing or
// corrupt, and when the WASM runtimes are absent (AC-14/AC-15 friendly).
import { describe, expect, it } from 'vitest';
import { selectEngineMode, httpRuntimeProbe } from '../src/engines/selection';
import { createEngineContext } from '../src/engines/context';
import { ModelStore } from '../src/models/store';
import { FakePackCache, sha256Hex } from './helpers';
import type { ModelPackDescriptor } from '../src/shared/types';

function descriptor(id: string, bytes: Uint8Array): ModelPackDescriptor {
  return {
    id,
    kind: id.startsWith('tinyasr') ? 'asr' : 'mt',
    langs: ['de', 'en'],
    url: `https://releases.test/${id}`,
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
  };
}

/** Seeds packs through the real install path with the network stubbed out. */
async function storeWith(packs: Array<[string, Uint8Array]>, corrupt?: string): Promise<ModelStore> {
  const cache = new FakePackCache();
  for (const [id, bytes] of packs) {
    const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, downloader).install(descriptor(id, bytes));
  }
  if (corrupt) await cache.put(`pack:${corrupt}`, new TextEncoder().encode('flipped bits!!'));
  return new ModelStore(cache);
}

const bytesOf = (id: string) => new TextEncoder().encode(`bytes-of-${id}`);
const deEnPacks = (): Array<[string, Uint8Array]> => [
  ['tinyasr-de', bytesOf('tinyasr-de')],
  ['bergamot-de-en', bytesOf('bergamot-de-en')],
];

const probeTrue = async () => true;
const probeFalse = async () => false;

describe('selectEngineMode', () => {
  it('selects REAL in demo/plain-browser sessions too (capability-based, not mode-locked)', async () => {
    const store = await storeWith(deEnPacks());
    expect(await selectEngineMode(store, 'de->en', { probeRuntime: probeTrue })).toEqual({
      mode: 'real',
      missingPacks: [],
    });
  });

  it('falls back to mocks when packs are missing (first run, nothing installed)', async () => {
    const result = await selectEngineMode(await storeWith([]), 'de->en', { probeRuntime: probeTrue });
    expect(result.mode).toBe('mock');
    expect(result.missingPacks).toEqual(['tinyasr-de', 'bergamot-de-en']);
  });

  it('falls back to mocks when a pack is missing (reports the gap)', async () => {
    const store = await storeWith([['tinyasr-de', bytesOf('tinyasr-de')]]);
    const result = await selectEngineMode(store, 'de->en', { probeRuntime: probeTrue });
    expect(result.mode).toBe('mock');
    expect(result.missingPacks).toEqual(['bergamot-de-en']);
  });

  it('falls back to mocks when a cached pack is corrupt (checksum verified on load)', async () => {
    const store = await storeWith(deEnPacks(), 'tinyasr-de');
    const result = await selectEngineMode(store, 'de->en', { probeRuntime: probeTrue });
    expect(result.mode).toBe('mock');
  });

  it('falls back to mocks when the WASM runtimes are absent (404 / unreachable)', async () => {
    const store = await storeWith(deEnPacks());
    const result = await selectEngineMode(store, 'de->en', { probeRuntime: probeFalse });
    expect(result.mode).toBe('mock');
    expect(result.missingPacks).toEqual([]);
  });

  it('first-run flow: mock before install, REAL after ensureModels installs the packs', async () => {
    // Before the first Start: nothing cached -> mock fallback.
    const cache = new FakePackCache();
    const pre = await selectEngineMode(new ModelStore(cache), 'de->en', { probeRuntime: probeTrue });
    expect(pre.mode).toBe('mock');

    // App.ensureModelsForPair installs the missing packs (manifest + network
    // stubbed, same as the modelGate tests)...
    const manifest = deEnPacks().map(([id, bytes]) => ({
      id,
      kind: id.startsWith('tinyasr') ? 'asr' : 'mt',
      langs: ['de', 'en'],
      url: `https://releases.test/${id}`,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    })) as ModelPackDescriptor[];
    for (const [id, bytes] of deEnPacks()) {
      const dl = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
      await new ModelStore(cache, dl).install(manifest.find((m) => m.id === id)!);
    }

    // ...and App re-selects on the next startSession: now real.
    const after = await selectEngineMode(new ModelStore(cache), 'de->en', { probeRuntime: probeTrue });
    expect(after).toEqual({ mode: 'real', missingPacks: [] });
  });
});

describe('httpRuntimeProbe', () => {
  it('false when either runtime asset is missing (404), after checking both once', async () => {
    let calls = 0;
    const fetchFn = (async (input: RequestInfo | URL) => {
      calls++;
      if (String(input).includes('bergamot')) return new Response(null, { status: 404 });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    expect(await httpRuntimeProbe(fetchFn)()).toBe(false);
    expect(calls).toBe(2);
  });

  it('treats network failure as missing runtimes', async () => {
    const fetchFn = (async () => {
      throw new TypeError('offline');
    }) as unknown as typeof fetch;
    expect(await httpRuntimeProbe(fetchFn)()).toBe(false);
  });
});

describe('createEngineContext', () => {
  it('mock mode: prefixed mock MT and mock ASR for the pair source language', async () => {
    const ctx = createEngineContext({ mode: 'mock', store: await storeWith([]) });
    const asr = ctx.createAsr('de->en', { onPartial: () => undefined, onFinal: () => undefined });
    expect(asr.language).toBe('de');
    const mt = await ctx.getMt('de->en');
    expect(await mt.translate('Hallo', 'de', 'en')).toBe('[en] Hallo');
  });

  it('real mode: creates a real ASR engine bound to the source language', async () => {
    const created: string[] = [];
    const ctx = createEngineContext({
      mode: 'real',
      store: await storeWith(deEnPacks()),
      createAsrWorker: () => {
        created.push('asr-worker');
        return {
          postMessage: () => undefined,
          onmessage: null,
          terminate: () => undefined,
        };
      },
      createMtWorker: () => ({
        postMessage: () => undefined,
        onmessage: null,
        terminate: () => undefined,
      }),
      runtime: { tinyasrWasm: '/wasm/tinyasr.wasm', bergamotWasm: '/wasm/bergamot-translator-worker.wasm' },
    });
    const asr = ctx.createAsr('de->en', { onPartial: () => undefined, onFinal: () => undefined });
    expect(asr.language).toBe('de');
    expect(created).toEqual(['asr-worker']);
    ctx.dispose();
  });

  it('#75 rework 1: rollover create/dispose cycles REUSE one persistent worker per language; context dispose terminates it', async () => {
    const workers: Array<{ terminated: boolean; postMessage: () => undefined; onmessage: null }> = [];
    const ctx = createEngineContext({
      mode: 'real',
      store: await storeWith(deEnPacks()),
      createAsrWorker: () => {
        const w = {
          terminated: false,
          postMessage: () => undefined,
          onmessage: null,
          terminate: () => {
            w.terminated = true;
          },
        } as {
          terminated: boolean;
          postMessage: () => undefined;
          onmessage: null;
          terminate: () => void;
        };
        workers.push(w);
        return w as unknown as { postMessage: () => undefined; onmessage: null; terminate: () => void };
      },
      createMtWorker: () => ({
        postMessage: () => undefined,
        onmessage: null,
        terminate: () => undefined,
      }),
      runtime: { tinyasrWasm: '/wasm/tinyasr.wasm', bergamotWasm: '/wasm/bergamot-translator-worker.wasm' },
    });
    const cb = { onPartial: () => undefined, onFinal: () => undefined };
    // The silent-rollover swap pattern: dispose the previous engine, create a
    // replacement for the SAME pair — must NOT create/terminate workers.
    const e1 = ctx.createAsr('de->en', cb);
    const e2 = ctx.createAsr('de->en', cb); // rollover swap
    const e3 = ctx.createAsr('de->en', cb); // recovery replacement
    expect(workers).toHaveLength(1); // ONE persistent worker reused across all three engines
    e1.dispose();
    e2.dispose();
    expect(workers[0].terminated).toBe(false); // detach — worker stays alive for reuse
    // undelivered pending is handed over: e1 fed chunks while not ready -> e3 drains
    e3.dispose();
    const eEn = ctx.createAsr('en->de', cb); // different language -> own worker (own model pack)
    expect(workers).toHaveLength(2);
    eEn.dispose();
    ctx.dispose(); // session teardown terminates the persistent workers
    expect(workers.map((w) => w.terminated)).toEqual([true, true]);
  });
});
