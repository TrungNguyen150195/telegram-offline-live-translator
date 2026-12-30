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
  it('demo mode always uses mocks and never probes runtimes', async () => {
    let probed = false;
    const result = await selectEngineMode(await storeWith([]), 'de->en', {
      demoMode: true,
      probeRuntime: async () => {
        probed = true;
        return true;
      },
    });
    expect(result).toEqual({ mode: 'mock', missingPacks: [] });
    expect(probed).toBe(false);
  });

  it('real mode when every required pack is installed and runtimes are present', async () => {
    const store = await storeWith(deEnPacks());
    expect(await selectEngineMode(store, 'de->en', { demoMode: false, probeRuntime: probeTrue })).toEqual({
      mode: 'real',
      missingPacks: [],
    });
  });

  it('falls back to mocks and reports the gap when a pack is missing', async () => {
    const store = await storeWith([['tinyasr-de', bytesOf('tinyasr-de')]]);
    const result = await selectEngineMode(store, 'de->en', { demoMode: false, probeRuntime: probeTrue });
    expect(result.mode).toBe('mock');
    expect(result.missingPacks).toEqual(['bergamot-de-en']);
  });

  it('falls back to mocks when a cached pack is corrupt (checksum verified on load)', async () => {
    const store = await storeWith(deEnPacks(), 'tinyasr-de');
    const result = await selectEngineMode(store, 'de->en', { demoMode: false, probeRuntime: probeTrue });
    expect(result.mode).toBe('mock');
  });

  it('falls back to mocks when the WASM runtimes are absent (404 / unreachable)', async () => {
    const store = await storeWith(deEnPacks());
    const result = await selectEngineMode(store, 'de->en', { demoMode: false, probeRuntime: probeFalse });
    expect(result.mode).toBe('mock');
    expect(result.missingPacks).toEqual([]);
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
});
