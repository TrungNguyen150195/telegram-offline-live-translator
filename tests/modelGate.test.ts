/**
 * AC-14 / AC-15 regression tests for the app-level model gate
 * (src/app/modelGate.ts, backed by src/models/planner.ts):
 *  (a) cache-first offline start — cached pair, manifest fetch fails,
 *      session still starts, offline banner set, gate returns ok;
 *  (b) missing-pack-only download — only genuinely missing packs are fetched;
 *  plus the dismissible-offline-banner state semantics (component behaviour
 *  is covered in offlineBanner.test.tsx).
 */
import { describe, expect, it } from 'vitest';
import { ModelStore } from '../src/models/store';
import { ensureModelsForPair, gateErrorMessage, planModelsForPair } from '../src/app/modelGate';
import { requiredPackIds } from '../src/models/packIds';
import { ErrorCode, AppError } from '../src/shared/errors';
import type { ModelPackDescriptor } from '../src/shared/types';
import { FakePackCache, sha256Hex } from './helpers';

/** The shipped release manifest, restricted to what the tests reference. */
const MANIFEST: ModelPackDescriptor[] = [
  'tinyasr-de',
  'tinyasr-en',
  'tinyasr-vi',
  'bergamot-de-en',
  'bergamot-en-de',
  'bergamot-en-vi',
  'bergamot-vi-en',
].map((id) => makeDescriptor(id));

function makeDescriptor(id: string): ModelPackDescriptor {
  const data = new TextEncoder().encode(`bytes-of-${id}`);
  return {
    id,
    kind: id.startsWith('tinyasr') ? 'asr' : 'mt',
    langs: id.replace('bergamot-', '').replace('tinyasr-', '').split('-') as ModelPackDescriptor['langs'],
    url: `https://releases.test/${id}.bin`,
    sha256: sha256Hex(data),
    bytes: data.byteLength,
  };
}

function bytesFor(id: string): Uint8Array {
  return new TextEncoder().encode(`bytes-of-${id}`);
}

/** Store whose downloader records every requested URL and reports progress. */
function storeWith(cache: FakePackCache, requestedUrls: string[] = []): ModelStore {
  const downloader = {
    download: async (
      url: string,
      opts: { onProgress?: (p: { receivedBytes: number; totalBytes: number; fraction: number }) => void },
    ) => {
      requestedUrls.push(url);
      opts.onProgress?.({ receivedBytes: 1, totalBytes: 1, fraction: 1 });
      const id = url.split('/').pop()!.replace('.bin', '');
      return bytesFor(id);
    },
  } as unknown as ConstructorParameters<typeof ModelStore>[1];
  return new ModelStore(cache, downloader);
}

/** Install a pack straight into the cache (as a previous online run would). */
async function seed(cache: FakePackCache, id: string): Promise<void> {
  const data = bytesFor(id);
  const pack = { ...makeDescriptor(id), sha256: sha256Hex(data), bytes: data.byteLength };
  const downloader = { download: async () => data } as unknown as ConstructorParameters<typeof ModelStore>[1];
  await new ModelStore(cache, downloader).install(pack);
}

type FetchSpy = typeof fetch & { calls: number };

/** fetchFn that behaves like an offline browser (airplane mode). */
function offlineFetch(): FetchSpy {
  const fn = (async () => {
    fn.calls++;
    throw new TypeError('Failed to fetch');
  }) as unknown as FetchSpy;
  fn.calls = 0;
  return fn;
}

function countingFetch(res: Response | 'reject'): FetchSpy {
  const fn = (async () => {
    fn.calls++;
    if (res === 'reject') throw new TypeError('Failed to fetch');
    return res;
  }) as unknown as FetchSpy;
  fn.calls = 0;
  return fn;
}

describe('ensureModelsForPair (AC-14/AC-15)', () => {
  it('requiredPackIds match the shipped manifest convention (regression: pack-id mismatch)', () => {
    expect(requiredPackIds('de->en')).toEqual(['tinyasr-de', 'bergamot-de-en']);
    expect(requiredPackIds('en->de')).toEqual(['tinyasr-en', 'bergamot-en-de']);
    expect(requiredPackIds('de->vi')).toEqual(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi']);
    expect(requiredPackIds('vi->de')).toEqual(['tinyasr-vi', 'bergamot-vi-en', 'bergamot-en-de']);
    const manifestIds = new Set(MANIFEST.map((p) => p.id));
    for (const pair of ['de->en', 'en->de', 'de->vi', 'vi->de'] as const) {
      for (const id of requiredPackIds(pair)) {
        expect(manifestIds.has(id)).toBe(true); // every derived id must be installable
      }
    }
  });

  it('(a) cache-first offline start: cached pair starts with ZERO manifest/network fetches', async () => {
    const cache = new FakePackCache();
    await seed(cache, 'tinyasr-de');
    await seed(cache, 'bergamot-de-en');
    const fetchFn = countingFetch('reject'); // airplane mode — anything online must fail
    const requestedUrls: string[] = [];
    const store = storeWith(cache, requestedUrls);

    const result = await ensureModelsForPair({ store, fetchFn }, 'de->en');

    expect(result).toEqual({ ok: true, offline: false, error: null });
    expect(fetchFn.calls).toBe(0); // cache-first: no manifest fetch at all
    expect(requestedUrls).toEqual([]); // and no pack downloads
  });

  it('(a) manifest fetch failing offline is non-blocking: ok=true, offline banner, session starts', async () => {
    const cache = new FakePackCache();
    await seed(cache, 'tinyasr-de'); // ASR pack cached; MT pack missing
    const fetchFn = offlineFetch(); // airplane mode: manifest fetch rejects
    const requestedUrls: string[] = [];
    const store = storeWith(cache, requestedUrls);

    const result = await ensureModelsForPair({ store, fetchFn }, 'de->en');

    // AC-14: the missing-pack path hits the manifest, the fetch fails, and
    // instead of a blocking download error the dismissible offline banner is
    // set and the session still starts from the cached packs.
    expect(result.ok).toBe(true);
    expect(result.offline).toBe(true);
    expect(result.error).toBeNull();
    expect(fetchFn.calls).toBe(2); // override + committed manifest both attempted (issue #38 fall-through)
    expect(requestedUrls).toEqual([]); // no pack download attempted offline
  });

  it('(a) offline start via load(): fetch is only reached when a pack is genuinely missing', async () => {
    const cache = new FakePackCache();
    await seed(cache, 'tinyasr-de');
    await seed(cache, 'bergamot-de-en');
    let fetchCalled = 0;
    const fetchFn = (async () => {
      fetchCalled++;
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    const store = storeWith(cache);

    const result = await ensureModelsForPair({ store, fetchFn }, 'de->en');
    expect(fetchCalled).toBe(0);
    expect(result.offline).toBe(false);
  });

  it('(b) missing-pack-only download: cached packs are not re-downloaded', async () => {
    const cache = new FakePackCache();
    await seed(cache, 'tinyasr-de'); // only the ASR pack is cached
    const manifestBody = JSON.stringify(MANIFEST);
    const fetchFn = countingFetch(new Response(manifestBody, { status: 200 }));
    const requestedUrls: string[] = [];
    const store = storeWith(cache, requestedUrls);

    const result = await ensureModelsForPair({ store, fetchFn }, 'de->en');

    expect(result).toEqual({ ok: true, offline: false, error: null });
    // Exactly one network download: the genuinely missing MT pack. The cached
    // tinyasr-de pack is served from the cache untouched.
    expect(requestedUrls).toEqual(['https://releases.test/bergamot-de-en.bin']);
    expect(await store.load('bergamot-de-en')).toEqual(bytesFor('bergamot-de-en'));
    expect(await store.load('tinyasr-de')).toEqual(bytesFor('tinyasr-de'));
  });

  it('(b) pivot pair downloads both directional MT packs (de->vi via en)', async () => {
    const cache = new FakePackCache();
    await seed(cache, 'tinyasr-de');
    await seed(cache, 'bergamot-de-en');
    const manifestBody = JSON.stringify(MANIFEST);
    const fetchFn = countingFetch(new Response(manifestBody, { status: 200 }));
    const requestedUrls: string[] = [];
    const store = storeWith(cache, requestedUrls);

    const result = await ensureModelsForPair({ store, fetchFn }, 'de->vi');

    expect(result.ok).toBe(true);
    expect(requestedUrls).toEqual(['https://releases.test/bergamot-en-vi.bin']);
  });

  it('(b) progress is reported per pack id (AC-9 banner)', async () => {
    const cache = new FakePackCache();
    const manifestBody = JSON.stringify(MANIFEST);
    const fetchFn = countingFetch(new Response(manifestBody, { status: 200 }));
    const store = storeWith(cache);
    const seen: string[] = [];

    await ensureModelsForPair(
      { store, fetchFn, onProgress: (id) => seen.push(id) },
      'de->en',
    );

    expect(seen).toContain('bergamot-de-en');
    expect(seen).toContain('tinyasr-de');
  });

  it('corrupt cached pack is NOT counted as installed (checksum-verified gate)', async () => {
    const cache = new FakePackCache();
    await seed(cache, 'tinyasr-de');
    await seed(cache, 'bergamot-de-en');
    // Flip bits in the cached MT pack: the gate reads via store.load(), which
    // re-verifies the SHA-256 on every load (non-regression invariant) — a
    // corrupt pack must never silently pass as "installed" (QA loop-2 note).
    await cache.put('pack:bergamot-de-en', new TextEncoder().encode('flipped-bits!!'));
    const fetchFn = countingFetch(new Response(JSON.stringify(MANIFEST), { status: 200 }));
    const requestedUrls: string[] = [];
    const store = storeWith(cache, requestedUrls);

    const result = await ensureModelsForPair({ store, fetchFn }, 'de->en');

    expect(result.ok).toBe(false); // corrupt cache is surfaced, not masked
    expect(result.error).toMatch(/corrupted|retry/i);
    expect(requestedUrls).toEqual([]); // no blind re-download on a corrupt read
  });

  it('pack missing from the manifest is an actionable blocking error (AC-15)', async () => {
    const cache = new FakePackCache();
    const manifestBody = JSON.stringify([makeDescriptor('tinyasr-de')]); // MT pack absent
    const fetchFn = countingFetch(new Response(manifestBody, { status: 200 }));
    const store = storeWith(cache);

    const result = await ensureModelsForPair({ store, fetchFn }, 'de->en');

    expect(result.ok).toBe(false);
    expect(result.offline).toBe(false);
    expect(result.error).toMatch(/You can retry later\./);
  });

  it('offline is only non-blocking for NetworkOffline; other errors block (AC-15)', async () => {
    expect(
      gateErrorMessage(new AppError(ErrorCode.StorageQuotaExceeded, 'quota', true)),
    ).toMatch(/Free up space/);
    expect(
      gateErrorMessage(new AppError(ErrorCode.ChecksumMismatch, 'corrupt', true)),
    ).toMatch(/retry/);
    expect(gateErrorMessage(new AppError(ErrorCode.DownloadFailed, 'HTTP 503', true))).toMatch(
      /retry later/,
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #36 (AC-1): every client manifest fetch must bypass the browser HTTP
// cache. The fix is the single chokepoint `fetchManifestAt` in
// src/models/planner.ts, so BOTH client paths — (a) the model gate
// (ensureModelsForPair via fetchManifestWithLocalOverride) and (b) the
// consent plan (planModelsForPair) — must spy requests carrying
// `cache: 'no-store'`, with no per-call-site duplication.
// ---------------------------------------------------------------------------
type InitSpy = typeof fetch & { calls: number; inits: Array<RequestInit | undefined>; urls: string[] };

/** Fetch spy serving the local-override 404 fall-through, recording every init. */
function manifestFetchSpy(manifestBody: string): InitSpy {
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fn.calls++;
    fn.inits.push(init);
    fn.urls.push(String(input));
    if (String(input).endsWith('manifest.local.json')) return new Response('none', { status: 404 });
    return new Response(manifestBody, { status: 200 });
  }) as unknown as InitSpy;
  fn.calls = 0;
  fn.inits = [];
  fn.urls = [];
  return fn;
}

describe('manifest fetch freshness (issue #36, AC-1)', () => {
  it('(a) gate path: every manifest request carries cache: no-store (no-store overrides 404 fall-through)', async () => {
    const cache = new FakePackCache(); // nothing cached -> manifest fetch required
    const fetchFn = manifestFetchSpy(JSON.stringify(MANIFEST));
    const store = storeWith(cache);

    const result = await ensureModelsForPair({ store, fetchFn }, 'de->en');

    expect(result).toEqual({ ok: true, offline: false, error: null });
    // Local override 404 + committed manifest = exactly two requests, both fresh.
    expect(fetchFn.calls).toBe(2);
    expect(fetchFn.urls).toEqual([
      expect.stringContaining('manifest.local.json'),
      expect.stringContaining('manifest.json'),
    ]);
    for (const init of fetchFn.inits) {
      expect(init).toMatchObject({ cache: 'no-store' });
    }
  });

  it('(b) plan path: every manifest request carries cache: no-store', async () => {
    const cache = new FakePackCache(); // nothing cached -> manifest fetch required
    const fetchFn = manifestFetchSpy(JSON.stringify(MANIFEST));
    const store = storeWith(cache);

    const plan = await planModelsForPair({ store, fetchFn }, 'de->en');

    expect(plan.complete).toBe(false);
    expect(plan.offline).toBe(false);
    expect(plan.missing.map((p) => p.id)).toEqual(['tinyasr-de', 'bergamot-de-en']);
    expect(fetchFn.calls).toBe(2); // no extra fetches beyond the fall-through pair
    for (const init of fetchFn.inits) {
      expect(init).toMatchObject({ cache: 'no-store' });
    }
  });
});
