/** AC-9: atomic, checksum-verified install. */
import { describe, expect, it } from 'vitest';
import { AtomicInstaller } from '../src/models/installer';
import { ErrorCode } from '../src/shared/errors';
import { FakePackCache, sha256Hex } from './helpers';

const DATA = new TextEncoder().encode('model-bytes-123');
const SHA = sha256Hex(DATA);

class QuotaCache extends FakePackCache {
  failOn: 'put' | null = null;
  async put(key: string, data: Uint8Array): Promise<void> {
    if (this.failOn === 'put' && !key.startsWith('partial:')) {
      const e = new Error('quota');
      e.name = 'QuotaExceededError';
      throw e;
    }
    await super.put(key, data);
  }
}

describe('AtomicInstaller', () => {
  it('publishes only after checksum-verified partial write (AC-9)', async () => {
    const cache = new FakePackCache();
    const installer = new AtomicInstaller(cache);
    const { meta } = await installer.install('tinyasr-de', DATA, SHA);
    expect(await cache.get('pack:tinyasr-de')).toEqual(DATA);
    expect(await cache.get('partial:tinyasr-de')).toBeUndefined();
    expect(meta).toEqual({ id: 'tinyasr-de', sha256: SHA, bytes: DATA.byteLength, installedAt: expect.any(Number) });
  });

  it('never installs a corrupt pack and leaves no partial behind (AC-9)', async () => {
    const cache = new FakePackCache();
    const installer = new AtomicInstaller(cache);
    const corrupt = new TextEncoder().encode('corrupt!!');
    await expect(installer.install('tinyasr-de', corrupt, SHA)).rejects.toMatchObject({
      code: ErrorCode.ChecksumMismatch,
    });
    expect(await cache.get('pack:tinyasr-de')).toBeUndefined();
    expect(await cache.get('partial:tinyasr-de')).toBeUndefined();
  });

  it('maps quota failures to STORAGE_QUOTA_EXCEEDED and cleans up (AC-15)', async () => {
    const cache = new QuotaCache();
    cache.failOn = 'put';
    const installer = new AtomicInstaller(cache);
    await expect(installer.install('mt-en-de', DATA, SHA)).rejects.toMatchObject({
      code: ErrorCode.StorageQuotaExceeded,
      retryable: true,
    });
    expect(await cache.get('partial:mt-en-de')).toBeUndefined();
    expect(await cache.get('pack:mt-en-de')).toBeUndefined();
  });

  it('cleans aborted partial installs', async () => {
    const cache = new FakePackCache();
    const installer = new AtomicInstaller(cache);
    await cache.put('partial:mt-en-de', DATA);
    await installer.cleanupAborted('mt-en-de');
    expect(await cache.keys()).toEqual([]);
  });
});
