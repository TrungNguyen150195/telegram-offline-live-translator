import { createHash } from 'node:crypto';

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

/** In-memory PackCache fake for installer/store tests. */
export class FakePackCache {
  private readonly map = new Map<string, Uint8Array>();

  async put(key: string, data: Uint8Array): Promise<void> {
    this.map.set(key, data);
  }
  async get(key: string): Promise<Uint8Array | undefined> {
    return this.map.get(key);
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
  async keys(): Promise<string[]> {
    return [...this.map.keys()];
  }
}
