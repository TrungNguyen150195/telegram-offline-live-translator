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
