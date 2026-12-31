// Dev-override manifest resolution (issue #2 + #38): manifest.local.json is
// preferred when present; ANY failure of the override url (404 / 200+HTML /
// network) falls through to the committed manifest; the LAST url keeps strict
// error propagation (preserving the AC-14 single-fetch / AC-15 semantics).
import { describe, expect, it } from 'vitest';
import { fetchManifestWithLocalOverride } from '../src/models/planner';
import { AppError, ErrorCode } from '../src/shared/errors';
import type { ModelPackDescriptor } from '../src/shared/types';

const manifest: ModelPackDescriptor[] = [
  { id: 'tinyasr-de', kind: 'asr', langs: ['de'], url: 'https://x/de', sha256: 'ab', bytes: 1 },
];

describe('fetchManifestWithLocalOverride', () => {
  it('uses the local override when it exists (short-circuits: manifest.json never fetched)', async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (String(input).endsWith('manifest.local.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await fetchManifestWithLocalOverride(fetchFn, ['a/manifest.local.json', 'b/manifest.json']);
    expect(result).toEqual(manifest);
    expect(urls).toEqual(['a/manifest.local.json']);
  });

  it('falls through to the committed manifest on a 404 for the local override (AC-2)', async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (String(input).endsWith('manifest.local.json')) return new Response('none', { status: 404 });
      return new Response(JSON.stringify(manifest), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await fetchManifestWithLocalOverride(fetchFn, ['a/manifest.local.json', 'b/manifest.json']);
    expect(result).toEqual(manifest);
    expect(urls).toEqual(['a/manifest.local.json', 'b/manifest.json']);
  });

  it('falls through when the override returns 200 with an HTML body (SPA fallback, AC-1, issue #38)', async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (String(input).endsWith('manifest.local.json')) {
        return new Response('<!doctype html><html><body>index</body></html>', { status: 200 });
      }
      return new Response(JSON.stringify(manifest), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await fetchManifestWithLocalOverride(fetchFn, ['a/manifest.local.json', 'b/manifest.json']);
    expect(result).toEqual(manifest);
    expect(urls).toEqual(['a/manifest.local.json', 'b/manifest.json']);
  });

  it('falls through when the override fetch rejects at network level (AC-3, issue #38)', async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (String(input).endsWith('manifest.local.json')) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify(manifest), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await fetchManifestWithLocalOverride(fetchFn, ['a/manifest.local.json', 'b/manifest.json']);
    expect(result).toEqual(manifest);
    expect(urls).toEqual(['a/manifest.local.json', 'b/manifest.json']);
  });

  it('a failure of the FINAL url surfaces immediately as NetworkOffline (AC-4)', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      throw new TypeError('offline');
    }) as unknown as typeof fetch;
    await expect(fetchManifestWithLocalOverride(fetchFn, ['a', 'b'])).rejects.toThrow('Cannot reach b');
    expect(calls).toBe(2);
  });

  it('other HTTP errors of the FINAL url are not masked (AC-15)', async () => {
    const fetchFn = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
    await expect(fetchManifestWithLocalOverride(fetchFn, ['a', 'b'])).rejects.toThrow('HTTP 500');
  });

  it('a non-ok FINAL url maps to the typed DownloadFailed error (AC-4)', async () => {
    const fetchFn = (async () => new Response('gone', { status: 404 })) as unknown as typeof fetch;
    const err = await fetchManifestWithLocalOverride(fetchFn, ['a', 'b']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(ErrorCode.DownloadFailed);
  });

  it('an invalid JSON body on the FINAL url propagates (AC-4)', async () => {
    const fetchFn = (async () => new Response('<html>not json</html>', { status: 200 })) as unknown as typeof fetch;
    await expect(fetchManifestWithLocalOverride(fetchFn, ['a', 'b'])).rejects.toThrow();
  });
});
