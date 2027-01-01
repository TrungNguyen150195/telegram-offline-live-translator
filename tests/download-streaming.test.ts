/**
 * Issue #46 — memory-bounded streaming download/install (AC-DL-L1..L5).
 *
 * The ~1.3 GB LLM pack used to accumulate all chunks, concat() them (2x peak)
 * and full-buffer crypto.subtle.digest them (3x peak) -> WKWebView jetsam at
 * ~100% progress, looping forever. These tests pin the new behavior:
 *   - streaming into ONE preallocated buffer, no concat;
 *   - INCREMENTAL SHA-256 over chunks (pure JS, zero-copy), verified against
 *     NIST vectors, crypto.subtle and the node-crypto oracle;
 *   - atomic publish WITHOUT the full read-back + re-hash cycle when the
 *     streamed digest is already verified (legacy path preserved otherwise);
 *   - abort/cleanup, resume, unknown/lying totalBytes — all with small
 *     fixtures, no ~1.3 GB fixtures in CI.
 */
import { describe, expect, it } from 'vitest';
import { IncrementalSha256 } from '../src/models/sha256';
import { sha256Hex as sha256HexSliced, SHA256_SLICE_BYTES } from '../src/models/checksum';
import { Downloader } from '../src/models/downloader';
import { AtomicInstaller, type PackCache } from '../src/models/installer';
import { ModelStore } from '../src/models/store';
import { ErrorCode } from '../src/shared/errors';
import type { Lang } from '../src/shared/types';
import { FakePackCache, sha256Hex, streamOf } from './helpers';

const TE = new TextEncoder();
const bytes = (s: string) => TE.encode(s);

// ---------------------------------------------------------------------------
// IncrementalSha256 — correctness of the pure-JS implementation
// ---------------------------------------------------------------------------
describe('IncrementalSha256 (issue #46 AC-DL-L2)', () => {
  it('matches the NIST FIPS 180-4 test vectors', () => {
    expect(new IncrementalSha256().digestHex()).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(new IncrementalSha256().update(bytes('abc')).digestHex()).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(
      new IncrementalSha256()
        .update(bytes('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))
        .digestHex(),
    ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    // One million 'a' (the classic million-a vector, 1 MB in CI — fine).
    const megA = new Uint8Array(1_000_000).fill(0x61);
    expect(new IncrementalSha256().update(megA).digestHex()).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });

  it('equals crypto.subtle.digest for a random buffer (the cross-check the issue mandates)', async () => {
    const data = new Uint8Array(65_537).map((_, i) => (i * 31 + 7) & 0xff);
    const subtle = new Uint8Array(await crypto.subtle.digest('SHA-256', data as unknown as ArrayBuffer));
    const subtleHex = [...subtle].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(new IncrementalSha256().update(data).digestHex()).toBe(subtleHex);
    expect(await sha256HexSliced(data)).toBe(subtleHex);
  });

  it('equals the node-crypto oracle for random buffers, incl. block boundaries and multi-slice input', async () => {
    // Lengths around the 64-byte block and 56-byte padding boundaries.
    for (const len of [1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000, 4097]) {
      const data = new Uint8Array(len).map((_, i) => (i * 97 + len) & 0xff);
      expect(new IncrementalSha256().update(data).digestHex()).toBe(sha256Hex(data));
      expect(await sha256HexSliced(data)).toBe(sha256Hex(data));
    }
    // Larger than TWO hash slices -> exercises the sliced loop in checksum.ts.
    const big = new Uint8Array(SHA256_SLICE_BYTES * 2 + 12345).map((_, i) => (i * 13) & 0xff);
    expect(await sha256HexSliced(big)).toBe(sha256Hex(big));
  });

  it('chunked updates at odd boundaries equal a single whole-buffer update', () => {
    const data = new Uint8Array(5000).map((_, i) => (i * 29 + 3) & 0xff);
    const whole = new IncrementalSha256().update(data).digestHex();
    for (const step of [1, 7, 64, 65, 100, 1024]) {
      const chunked = new IncrementalSha256();
      for (let off = 0; off < data.byteLength; off += step) {
        chunked.update(data.subarray(off, Math.min(off + step, data.byteLength)));
      }
      expect(chunked.digestHex()).toBe(whole);
    }
  });

  it('throws when updated after finalization', () => {
    const hash = new IncrementalSha256().update(bytes('x'));
    hash.digestHex();
    expect(() => hash.update(bytes('y'))).toThrow(/finalized/);
  });
});

// ---------------------------------------------------------------------------
// Downloader — streaming into ONE preallocated buffer + incremental digest
// ---------------------------------------------------------------------------
function chunkedFetch(chunks: Uint8Array[], opts: { status?: number; onCall?: (headers: Record<string, string>) => void } = {}) {
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    opts.onCall?.((init?.headers ?? {}) as Record<string, string>);
    return new Response(streamOf(chunks), { status: opts.status ?? 200 });
  }) as unknown as typeof fetch;
  return fetchFn;
}

describe('Downloader streaming (issue #46 AC-DL-L2/L5)', () => {
  const DATA = new Uint8Array(3000).map((_, i) => (i * 11 + 1) & 0xff);
  const SHA = sha256Hex(DATA);

  it('many small stream chunks assemble byte-exact; downloadWithDigest returns the verified digest', async () => {
    const smallChunks: Uint8Array[] = [];
    for (let off = 0; off < DATA.byteLength; off += 37) {
      smallChunks.push(DATA.slice(off, Math.min(off + 37, DATA.byteLength)));
    }
    const d = new Downloader();
    const result = await d.downloadWithDigest('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: DATA.byteLength,
      fetchFn: chunkedFetch(smallChunks),
    });
    expect(result.data).toEqual(DATA);
    expect(result.sha256).toBe(SHA); // incremental digest over chunks == whole-file oracle
    expect((await d.download('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: DATA.byteLength,
      fetchFn: chunkedFetch(smallChunks),
    }))).toEqual(DATA); // legacy wrapper unchanged
  });

  it('resume (206) folds the prefix into the SAME incremental hash — full-file digest verified', async () => {
    const prefix = DATA.slice(0, 400);
    let rangeHeader = '';
    const d = new Downloader();
    const out = await d.downloadWithDigest('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: DATA.byteLength,
      fetchFn: chunkedFetch([DATA.slice(400)], {
        status: 206,
        onCall: (headers) => { rangeHeader = headers.Range ?? ''; },
      }),
      resumeFrom: prefix,
    });
    expect(rangeHeader).toBe('bytes=400-');
    expect(out.data).toEqual(DATA);
    expect(out.sha256).toBe(SHA); // prefix + remainder hashed as one stream
  });

  it('unknown advertised size (totalBytes 0) grows the buffer — result still exact', async () => {
    const d = new Downloader();
    const result = await d.downloadWithDigest('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: 0, // manifest without size
      fetchFn: chunkedFetch([DATA.slice(0, 900), DATA.slice(900)]),
    });
    expect(result.data).toEqual(DATA);
    expect(result.sha256).toBe(SHA);
  });

  it('server overrunning the advertised size still yields the exact bytes (growth path)', async () => {
    const d = new Downloader();
    const result = await d.downloadWithDigest('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: 10, // lying manifest
      fetchFn: chunkedFetch([DATA.slice(0, 1500), DATA.slice(1500)]),
    });
    expect(result.data).toEqual(DATA);
    expect(result.sha256).toBe(SHA);
  });

  it('corrupted bytes are rejected before anything is returned (checksum verified during stream)', async () => {
    const corrupted = DATA.slice();
    corrupted[123] ^= 0xff;
    const d = new Downloader();
    await expect(
      d.downloadWithDigest('https://example.test/pack.bin', {
        expectedSha256: SHA,
        totalBytes: DATA.byteLength,
        fetchFn: chunkedFetch([corrupted.slice(0, 1000), corrupted.slice(1000)]),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ChecksumMismatch, retryable: true });
  });

  it('a truncated stream fails the checksum (never publishes a short pack)', async () => {
    const d = new Downloader();
    await expect(
      d.downloadWithDigest('https://example.test/pack.bin', {
        expectedSha256: SHA,
        totalBytes: DATA.byteLength,
        fetchFn: chunkedFetch([DATA.slice(0, 500)]), // stream ends early
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ChecksumMismatch });
  });

  it('an aborted stream maps to retryable NETWORK_OFFLINE (AC-DL-L5 abort path)', async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(DATA.slice(0, 100));
        signal.addEventListener('abort', () => c.error(new Error('aborted')));
      },
    });
    const fetchFn = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    const d = new Downloader();
    const pending = d.download('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: DATA.byteLength,
      fetchFn,
      signal,
    });
    controller.abort(); // abort while the read is pending
    await expect(pending).rejects.toMatchObject({ code: ErrorCode.NetworkOffline, retryable: true });
  });
});

// ---------------------------------------------------------------------------
// AtomicInstaller — publish without the full read-back/re-hash cycle
// ---------------------------------------------------------------------------
class CountingCache extends FakePackCache {
  getCalls = 0;
  override async get(key: string): Promise<Uint8Array | undefined> {
    this.getCalls += 1;
    return super.get(key);
  }
}

class QuotaOnFinalPut extends FakePackCache {
  async put(key: string, data: Uint8Array): Promise<void> {
    if (key.startsWith('pack:')) {
      const e = new Error('quota');
      e.name = 'QuotaExceededError';
      throw e;
    }
    await super.put(key, data);
  }
}

describe('AtomicInstaller fast publish (issue #46 AC-DL-L3)', () => {
  const DATA = bytes('llm-gguf-bytes');
  const SHA = sha256Hex(DATA);

  it('verified digest -> publishes with ZERO read-backs (no cache.get at all)', async () => {
    const cache = new CountingCache();
    const { meta } = await new AtomicInstaller(cache).install('llm-pack', DATA, SHA, { verifiedSha256: SHA });
    expect(await cache.get('pack:llm-pack')).toEqual(DATA); // (this call counts)
    expect(cache.getCalls).toBe(1); // exactly the assertion read — no phase-2 read-back
    expect(await cache.get('partial:llm-pack')).toBeUndefined(); // partial slot cleaned
    expect(meta).toEqual({ id: 'llm-pack', sha256: SHA, bytes: DATA.byteLength, installedAt: expect.any(Number) });
  });

  it('verified digest is case-insensitive', async () => {
    const cache = new CountingCache();
    await new AtomicInstaller(cache).install('llm-pack', DATA, SHA.toUpperCase(), { verifiedSha256: SHA });
    expect(cache.getCalls).toBe(0); // fast path taken
  });

  it('a WRONG verifiedSha256 falls back to full verification and rejects corrupt data', async () => {
    const cache = new FakePackCache();
    await expect(
      new AtomicInstaller(cache).install('llm-pack', bytes('corrupt!!'), SHA, { verifiedSha256: '0'.repeat(64) }),
    ).rejects.toMatchObject({ code: ErrorCode.ChecksumMismatch });
    expect(await cache.get('pack:llm-pack')).toBeUndefined();
    expect(await cache.get('partial:llm-pack')).toBeUndefined();
  });

  it('no verifiedSha256 -> legacy read-back-and-verify path unchanged (and still catches corruption)', async () => {
    const cache = new FakePackCache();
    await new AtomicInstaller(cache).install('ok-pack', DATA, SHA); // no opts
    expect(await cache.get('pack:ok-pack')).toEqual(DATA);
    await expect(
      new AtomicInstaller(new FakePackCache()).install('bad-pack', bytes('corrupt!!'), SHA),
    ).rejects.toMatchObject({ code: ErrorCode.ChecksumMismatch });
  });

  it('quota failure on the publish put maps to STORAGE_QUOTA_EXCEEDED and cleans the partial (fast path)', async () => {
    const cache = new QuotaOnFinalPut();
    await expect(
      new AtomicInstaller(cache).install('llm-pack', DATA, SHA, { verifiedSha256: SHA }),
    ).rejects.toMatchObject({ code: ErrorCode.StorageQuotaExceeded, retryable: true });
    expect(await cache.get('partial:llm-pack')).toBeUndefined();
    expect(await cache.get('pack:llm-pack')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// ModelStore — end-to-end streaming install + memory-bounded load re-verify
// ---------------------------------------------------------------------------
describe('ModelStore streaming install (issue #46 AC-DL-L3/L4/L5)', () => {
  const DATA = new Uint8Array(2048).map((_, i) => (i * 5 + 9) & 0xff);
  const SHA = sha256Hex(DATA);
  const PACK = {
    id: 'llm-qwen3-1.7b-q4',
    // kind 'llm' arrives with #44 (unmerged into main yet); ModelStore only
    // uses id/url/sha256/bytes, so 'mt' keeps this branch main-consistent.
    kind: 'mt' as const,
    langs: ['de', 'vi'] as Lang[],
    url: 'https://example.test/llm.bin',
    sha256: SHA,
    bytes: DATA.byteLength,
  };

  it('streams through the REAL Downloader and passes the verified digest to the installer (fast publish)', async () => {
    const cache = new FakePackCache();
    const lastOpts: { verifiedSha256?: string } = {};
    class SpyInstaller extends AtomicInstaller {
      override async install(
        packId: string,
        data: Uint8Array,
        expectedSha256: string,
        opts: { verifiedSha256?: string } = {},
      ) {
        lastOpts.verifiedSha256 = opts.verifiedSha256;
        return super.install(packId, data, expectedSha256, opts);
      }
    }
    const store = new ModelStore(cache, new Downloader(chunkedFetch([DATA])), new SpyInstaller(cache));
    const meta = await store.install(PACK, () => undefined);
    expect(lastOpts.verifiedSha256).toBe(SHA); // streaming digest flowed through
    expect(meta.sha256).toBe(SHA);
    expect(await store.load('llm-qwen3-1.7b-q4')).toEqual(DATA); // load re-verifies (incremental)
  });

  it('a failed/aborted download leaves NO partial or published pack behind (AC-DL-L3 cleanup)', async () => {
    const cache = new FakePackCache();
    const controller = new AbortController();
    const signal = controller.signal;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(DATA.slice(0, 100));
        signal.addEventListener('abort', () => c.error(new Error('aborted')));
      },
    });
    const fetchFn = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    // ModelStore.install() takes no per-call download options, so the aborting
    // fetch + signal are injected via a Downloader subclass (instance default).
    class AbortingDownloader extends Downloader {
      override async downloadWithDigest(url: string, opts: Parameters<Downloader['downloadWithDigest']>[1]) {
        return super.downloadWithDigest(url, { ...opts, fetchFn, signal });
      }
    }
    const store = new ModelStore(cache, new AbortingDownloader());
    const pending = store.install(PACK);
    controller.abort(); // abort while the download read is pending
    await expect(pending).rejects.toMatchObject({ code: ErrorCode.NetworkOffline });
    expect(await cache.get('partial:llm-qwen3-1.7b-q4')).toBeUndefined();
    expect(await cache.get('pack:llm-qwen3-1.7b-q4')).toBeUndefined();
  });

  it('corrupt published pack is still evicted on load (non-regression, now with bounded hashing)', async () => {
    const cache = new FakePackCache();
    const store = new ModelStore(cache, new Downloader(chunkedFetch([DATA])));
    await store.install(PACK);
    await cache.put('pack:llm-qwen3-1.7b-q4', bytes('flipped-bits!!'));
    await expect(store.load('llm-qwen3-1.7b-q4')).rejects.toMatchObject({ code: ErrorCode.ChecksumMismatch });
    expect(await cache.get('pack:llm-qwen3-1.7b-q4')).toBeUndefined(); // evicted
  });

  it('legacy fake downloaders (download-only) keep working through the fallback publish path', async () => {
    const cache = new FakePackCache();
    const fake = { download: async () => DATA } as unknown as ConstructorParameters<typeof ModelStore>[1];
    const store = new ModelStore(cache, fake);
    const meta = await store.install(PACK);
    expect(meta.id).toBe('llm-qwen3-1.7b-q4');
    expect(await store.load('llm-qwen3-1.7b-q4')).toEqual(DATA);
  });
});

// Type-level: PackCache remains structural for fakes.
const _typeGuard: PackCache = new FakePackCache();
void _typeGuard;
