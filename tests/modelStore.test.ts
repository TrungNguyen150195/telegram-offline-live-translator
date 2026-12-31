/** AC-10 / AC-15 + non-regression: cache reload, storage indicator, clear. */
import { describe, expect, it } from 'vitest';
import { ModelStore } from '../src/models/store';
import { ErrorCode } from '../src/shared/errors';
import type { ModelPackDescriptor } from '../src/shared/types';
import { FakePackCache, sha256Hex } from './helpers';

const DATA = new TextEncoder().encode('tinyasr-pack');
const PACK: ModelPackDescriptor = {
  id: 'tinyasr-de',
  kind: 'asr',
  langs: ['de'],
  url: 'https://example.test/tinyasr-de.bin',
  sha256: sha256Hex(DATA),
  bytes: DATA.byteLength,
};

function storeWith(cache: FakePackCache, data = DATA): ModelStore {
  const downloader = {
    download: async () => data,
  } as unknown as ConstructorParameters<typeof ModelStore>[1];
  return new ModelStore(cache, downloader);
}

describe('ModelStore', () => {
  it('install -> load-from-cache without re-download (AC-10)', async () => {
    const cache = new FakePackCache();
    const store = storeWith(cache);
    await store.install(PACK);
    // A fresh store over the same cache loads with no downloader involvement.
    const reloaded = new ModelStore(cache);
    expect(await reloaded.load('tinyasr-de')).toEqual(DATA);
    expect(await reloaded.totalBytes()).toBe(DATA.byteLength);
  });

  it('re-verifies checksum on load; corrupt entries are removed (non-regression)', async () => {
    const cache = new FakePackCache();
    const store = storeWith(cache);
    await store.install(PACK);
    // Corrupt the cached bytes in place.
    await cache.put('pack:tinyasr-de', new TextEncoder().encode('flipped-bits!!'));
    await expect(store.load('tinyasr-de')).rejects.toMatchObject({ code: ErrorCode.ChecksumMismatch });
    expect(await cache.get('pack:tinyasr-de')).toBeUndefined();
    expect(await cache.get('meta:tinyasr-de')).toBeUndefined();
  });

  it('storage indicator lists installed packs (AC-10)', async () => {
    const cache = new FakePackCache();
    const store = storeWith(cache);
    await store.install(PACK);
    const otherData = new TextEncoder().encode('12345');
    const other = { ...PACK, id: 'bergamot-en-de', bytes: 5, sha256: sha256Hex(otherData) };
    const downloader = { download: async () => otherData } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, downloader).install(other);
    const installed = await store.listInstalled();
    expect(installed.map((m) => m.id).sort()).toEqual(['bergamot-en-de', 'tinyasr-de']);
    expect(await store.totalBytes()).toBe(DATA.byteLength + 5);
  });

  it('clearAll removes only model keys; transcripts survive (non-regression)', async () => {
    const cache = new FakePackCache();
    const store = storeWith(cache);
    await store.install(PACK);
    await cache.put('transcripts.v1', new TextEncoder().encode('[{"id":"t-1"}]'));
    await store.clearAll();
    expect(await cache.get('pack:tinyasr-de')).toBeUndefined();
    expect(await cache.get('meta:tinyasr-de')).toBeUndefined();
    expect(await cache.get('transcripts.v1')).toEqual(new TextEncoder().encode('[{"id":"t-1"}]'));
  });

  it('isPairReady gates session start on all required packs (AC-14)', async () => {
    const cache = new FakePackCache();
    const store = storeWith(cache);
    await store.install(PACK);
    expect(await store.isPairReady(PACK, ['tinyasr-de'])).toBe(true);
    expect(await store.isPairReady(PACK, ['tinyasr-de', 'bergamot-en-de'])).toBe(false);
  });
});

// Concurrent-install dedupe (issue #9 QA): selecting a pair pre-Start AND
// pressing Start used to start TWO concurrent installs of the same packs
// (every call site creates its own ModelStore), and the racing AtomicInstaller
// runs interleaved writes to the same partial:/pack:/meta: keys -> spurious
// CHECKSUM_MISMATCH. The single-flight registry is MODULE-LEVEL (keyed by pack
// id) so it dedupes across ALL ModelStore instances.
describe('ModelStore concurrent install single-flight (issue #9 QA)', () => {
  function deferredDownload(data = DATA) {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let calls = 0;
    const downloader = {
      download: async () => {
        calls += 1;
        await gate;
        return data;
      },
    } as unknown as ConstructorParameters<typeof ModelStore>[1];
    return { downloader, release, calls: () => calls };
  }

  it('(a) two concurrent installs on ONE store -> exactly one download, both resolve valid meta', async () => {
    const cache = new FakePackCache();
    const { downloader, release, calls } = deferredDownload();
    const store = new ModelStore(cache, downloader);

    const both = Promise.all([store.install(PACK), store.install(PACK)]);
    release(); // downloads only settle once the gate is released
    const [m1, m2] = await both;

    expect(calls()).toBe(1); // one underlying download
    expect(m1).toEqual(m2);
    expect(m1.id).toBe('tinyasr-de');
    expect(await store.load('tinyasr-de')).toEqual(DATA); // cache entry valid
  });

  it('(b) concurrent installs across TWO DIFFERENT ModelStore instances sharing a cache -> still one download (the actual bug)', async () => {
    const cache = new FakePackCache();
    const { downloader, release, calls } = deferredDownload();

    const storeA = new ModelStore(cache, downloader);
    const storeB = new ModelStore(cache, downloader); // like App.ensureModels vs startSession

    const both = Promise.all([storeA.install(PACK), storeB.install(PACK)]);
    release();
    const [m1, m2] = await both;

    expect(calls()).toBe(1); // deduped across instances
    expect(m1).toEqual(m2);
    expect(await new ModelStore(cache).load('tinyasr-de')).toEqual(DATA);
  });

  it('(c) sequential installs still work (the registry entry is removed when settled)', async () => {
    const cache = new FakePackCache();
    let calls = 0;
    const downloader = {
      download: async () => {
        calls += 1;
        return DATA;
      },
    } as unknown as ConstructorParameters<typeof ModelStore>[1];
    const store = new ModelStore(cache, downloader);

    await store.install(PACK);
    await store.install(PACK); // re-install after settle: allowed, runs again
    expect(calls).toBe(2);
    expect(await store.load('tinyasr-de')).toEqual(DATA);
  });

  it('(d) a failed download clears the in-flight entry so a retry works', async () => {
    const cache = new FakePackCache();
    let fail = true;
    let calls = 0;
    const downloader = {
      download: async () => {
        calls += 1;
        if (fail) throw new Error('network gone');
        return DATA;
      },
    } as unknown as ConstructorParameters<typeof ModelStore>[1];
    const store = new ModelStore(cache, downloader);

    await expect(store.install(PACK)).rejects.toThrow('network gone');
    fail = false;
    const meta = await store.install(PACK); // retry: not joined with the dead promise
    expect(meta.id).toBe('tinyasr-de');
    expect(calls).toBe(2);
    expect(await store.load('tinyasr-de')).toEqual(DATA);
  });
});
