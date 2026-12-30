// Dev-override manifest resolution (issue #2): manifest.local.json is preferred
// when present, 404 falls through to the committed manifest, and network
// failures surface immediately (preserving the AC-14 single-fetch semantics).
import { describe, expect, it } from 'vitest';
import { fetchManifestWithLocalOverride } from '../src/models/planner';
import type { ModelPackDescriptor } from '../src/shared/types';

const manifest: ModelPackDescriptor[] = [
  { id: 'tinyasr-de', kind: 'asr', langs: ['de'], url: 'https://x/de', sha256: 'ab', bytes: 1 },
];

describe('fetchManifestWithLocalOverride', () => {
  it('uses the local override when it exists', async () => {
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

  it('falls back to the committed manifest on a 404 for the local override', async () => {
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

  it('a network failure surfaces immediately (exactly one fetch, AC-14)', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      throw new TypeError('offline');
    }) as unknown as typeof fetch;
    await expect(fetchManifestWithLocalOverride(fetchFn, ['a', 'b'])).rejects.toThrow('Cannot reach a');
    expect(calls).toBe(1);
  });

  it('other HTTP errors are not masked as 404 (AC-15)', async () => {
    const fetchFn = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
    await expect(fetchManifestWithLocalOverride(fetchFn, ['a', 'b'])).rejects.toThrow('HTTP 500');
  });
});
