/**
 * Cache API adapter implementing PackCache (AC-9/AC-10 use the Cache API
 * because it holds large binary blobs without the IndexedDB size/complexity
 * trade-offs; both work, Cache API is leaner here).
 */
import type { PackCache } from './installer';

export class CacheStoragePackCache implements PackCache {
  constructor(private readonly cacheName = 'model-packs-v1') {}

  private async open(): Promise<Cache> {
    return caches.open(this.cacheName);
  }

  private static toResponse(data: Uint8Array): Response {
    return new Response(data.slice().buffer as ArrayBuffer, {
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(data.byteLength) },
    });
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const cache = await this.open();
    await cache.put(new Request(`https://local.model-cache/${encodeURIComponent(key)}`), CacheStoragePackCache.toResponse(data));
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    const cache = await this.open();
    const res = await cache.match(new Request(`https://local.model-cache/${encodeURIComponent(key)}`));
    if (!res) return undefined;
    return new Uint8Array(await res.arrayBuffer());
  }

  async delete(key: string): Promise<boolean> {
    const cache = await this.open();
    return cache.delete(new Request(`https://local.model-cache/${encodeURIComponent(key)}`));
  }

  async keys(): Promise<string[]> {
    const cache = await this.open();
    const requests = await cache.keys();
    return requests.map((r) => decodeURIComponent(new URL(r.url).pathname.slice(1)));
  }
}
