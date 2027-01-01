/**
 * Issue #65 — the fused streaming download-to-native-persist path.
 *
 * Device defect: the 2.3 GB 4B pack download is jetsam-killed at ~80%
 * because the #46 buffer path preallocates Uint8Array(totalBytes) in the
 * WKWebView JS heap. These tests lock the fix:
 *  - the streaming core writes persistChunk sequentially (OQ-3 1 MiB
 *    chunks), computes the SAME incremental digest, and commits only with
 *    the right sha;
 *  - the path is truly STREAMING (a persist chunk is handed to the native
 *    side while the body is still being read — no full-size accumulation);
 *  - failures leave NO commit (the next persistBegin truncates the temp);
 *  - ModelStore routes >= 500 MB packs through the sink (499 MB stays on
 *    the buffer path) and adopts the result as a META-ONLY web entry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  STREAM_TO_NATIVE_THRESHOLD_BYTES,
  downloadAndPersistToNative,
  defaultStreamToNativeInstall,
} from '../src/models/streamToNative';
import { Downloader } from '../src/models/downloader';
import { ModelStore } from '../src/models/store';
import { AppError, ErrorCode } from '../src/shared/errors';
import { FakeLlamaBridge } from './fakeLlamaBridge';
import { FakePackCache, sha256Hex } from './helpers';
import { resetNativeLlamaProbeForTests, setLlamaCppBridgeForTests } from '../src/mt/llm/nativeLlama';
import { nativeLlmPackAvailable } from '../src/models/nativePersist';
import type { ModelPackDescriptor } from '../src/shared/types';

const MiB = 1024 * 1024;

function fakePack(bytes: number, sha256: string, id = 'llm-qwen3-4b-q4'): ModelPackDescriptor {
  return { id, kind: 'llm', langs: ['de', 'vi'], url: 'https://example.test/pack.gguf', sha256, bytes };
}

/** Deterministic pseudo-random payload (no 10 MB literal in the source). */
function makePayload(bytes: number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(bytes);
  let x = 0x9e3779b9;
  for (let i = 0; i < bytes; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    data[i] = x & 0xff;
  }
  return data;
}

function b64decode(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

/**
 * FakeLlamaBridge + retained persist payloads (the base fake strips base64
 * from its call log to keep it small).
 */
class RecordingBridge extends FakeLlamaBridge {
  persistPayloads: Uint8Array[] = [];
  override async persistChunk(opts: { packId: string; index: number; base64: string }): Promise<{ written: number }> {
    this.persistPayloads.push(b64decode(opts.base64));
    return super.persistChunk(opts);
  }
}

describe('downloadAndPersistToNative (streaming core)', () => {
  const PAYLOAD = makePayload(10 * MiB); // 10 MiB -> exactly 10 x 1 MiB persist chunks
  const SHA = createHash('sha256').update(PAYLOAD).digest('hex');

  function fakeFetchReturning(chunks: Uint8Array<ArrayBuffer>[]): typeof fetch {
    return (async () => new Response(new Blob(chunks).stream(), { status: 200 })) as unknown as typeof fetch;
  }

  it('streams the body into persistChunk in order (1 MiB chunks, OQ-3), commits with the verified sha', async () => {
    const bridge = new RecordingBridge();
    // 256 KiB network chunks: 40 chunks re-chunked into 10 x 1 MiB persists.
    const netChunk = 256 * 1024;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for (let off = 0; off < PAYLOAD.byteLength; off += netChunk) {
      chunks.push(PAYLOAD.subarray(off, Math.min(off + netChunk, PAYLOAD.byteLength)));
    }
    const result = await downloadAndPersistToNative({
      url: 'https://example.test/pack.gguf',
      packId: 'llm-qwen3-4b-q4',
      expectedSha256: SHA,
      totalBytes: PAYLOAD.byteLength,
      plugin: bridge,
      fetchFn: fakeFetchReturning(chunks),
    });

    // Sequence: persistBegin -> persistChunk 0..9 (ordered, each <= 1 MiB) -> persistCommit.
    const methods = bridge.calls.map((c) => c.method);
    expect(methods[0]).toBe('persistBegin');
    expect(methods[methods.length - 1]).toBe('persistCommit');
    const chunkCalls = bridge.calls.filter((c) => c.method === 'persistChunk');
    expect(chunkCalls).toHaveLength(10);
    chunkCalls.forEach((c, i) => expect(c.args.index).toBe(i));

    // Reassembled persisted bytes == the downloaded payload; per-chunk payload
    // never exceeds the 1 MiB handoff chunk (base64 overhead bounded per chunk).
    const reassembled = new Uint8Array(PAYLOAD.byteLength);
    let off = 0;
    for (const decoded of bridge.persistPayloads) {
      expect(decoded.byteLength).toBeLessThanOrEqual(MiB);
      reassembled.set(decoded, off);
      off += decoded.byteLength;
    }
    expect(off).toBe(PAYLOAD.byteLength);
    expect(sha256Hex(reassembled)).toBe(SHA); // reassembled == payload (digest; toEqual on 10 MiB is pathologically slow)

    // Digest + commit arguments.
    expect(result.sha256).toBe(SHA);
    expect(result.bytes).toBe(PAYLOAD.byteLength);
    expect(result.meta).toMatchObject({ id: 'llm-qwen3-4b-q4', sha256: SHA, bytes: PAYLOAD.byteLength });
    expect(bridge.files.get('llm-qwen3-4b-q4')).toBeDefined(); // FakeLlamaBridge commit itself verified the sha
    expect(bridge.methodCalls('persistCommit')).toBe(1);
  });

  it('is truly STREAMING: persistChunk(n) fires while the body is still mid-flight (no full-size JS accumulation)', async () => {
    const bridge = new RecordingBridge();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const fetchFn = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;

    const netChunk = PAYLOAD.subarray(0, 256 * 1024);
    const done = downloadAndPersistToNative({
      url: 'https://example.test/pack.gguf',
      packId: 'llm-qwen3-4b-q4',
      expectedSha256: SHA,
      totalBytes: PAYLOAD.byteLength,
      plugin: bridge,
      fetchFn,
    });

    // 4 x 256 KiB = exactly one 1 MiB persist chunk. If the implementation
    // accumulated the whole body before flushing, persistChunk(0) would NEVER
    // appear here and the gate below would time out.
    for (let i = 0; i < 4; i++) controller.enqueue(netChunk);
    await vi.waitFor(() => {
      expect(bridge.calls.some((c) => c.method === 'persistChunk' && c.args.index === 0)).toBe(true);
    });
    // Drain the rest (4 x 256 KiB were already enqueued above).
    for (let off = 4 * netChunk.byteLength; off < PAYLOAD.byteLength; off += netChunk.byteLength) {
      controller.enqueue(PAYLOAD.subarray(off, Math.min(off + netChunk.byteLength, PAYLOAD.byteLength)));
    }
    controller.close();
    const result = await done;
    expect(result.sha256).toBe(SHA);
    expect(bridge.methodCalls('persistChunk')).toBe(10);
  });

  it('failure MID-STREAM: error propagates, persistCommit is NEVER called, a retry succeeds from 0 (persistBegin truncates the temp)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.failChunkAt = 3; // native side fails mid-write
    const netChunk = 256 * 1024;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for (let off = 0; off < PAYLOAD.byteLength; off += netChunk) {
      chunks.push(PAYLOAD.subarray(off, Math.min(off + netChunk, PAYLOAD.byteLength)));
    }

    await expect(
      downloadAndPersistToNative({
        url: 'https://example.test/pack.gguf',
        packId: 'llm-qwen3-4b-q4',
        expectedSha256: SHA,
        totalBytes: PAYLOAD.byteLength,
        plugin: bridge,
        fetchFn: fakeFetchReturning(chunks),
      }),
    ).rejects.toBeInstanceOf(AppError);
    expect(bridge.methodCalls('persistCommit')).toBe(0);
    expect(bridge.files.has('llm-qwen3-4b-q4')).toBe(false); // never published

    // Retry after the failure: the fresh persistBegin truncates the partial
    // temp and the full download restarts from 0 (documented trade-off).
    bridge.failChunkAt = null;
    const result = await downloadAndPersistToNative({
      url: 'https://example.test/pack.gguf',
      packId: 'llm-qwen3-4b-q4',
      expectedSha256: SHA,
      totalBytes: PAYLOAD.byteLength,
      plugin: bridge,
      fetchFn: fakeFetchReturning(chunks),
    });
    expect(result.sha256).toBe(SHA);
    expect(sha256Hex(bridge.files.get('llm-qwen3-4b-q4')!)).toBe(SHA); // full 10 MiB rewritten from 0
  });

  it('connection lost mid-body: retryable NETWORK_OFFLINE, no commit', async () => {
    const bridge = new FakeLlamaBridge();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const fetchFn = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    const done = downloadAndPersistToNative({
      url: 'https://example.test/pack.gguf',
      packId: 'llm-qwen3-4b-q4',
      expectedSha256: SHA,
      totalBytes: PAYLOAD.byteLength,
      plugin: bridge,
      fetchFn,
    });
    controller.enqueue(PAYLOAD.subarray(0, 1024));
    await Promise.resolve();
    controller.error(new TypeError('connection reset'));
    await expect(done).rejects.toMatchObject({ code: ErrorCode.NetworkOffline, retryable: true });
    expect(bridge.methodCalls('persistCommit')).toBe(0);
    expect(bridge.files.has('llm-qwen3-4b-q4')).toBe(false);
  });

  it('sha mismatch: CHECKSUM_MISMATCH before persistCommit — the temp file is never published', async () => {
    const bridge = new FakeLlamaBridge();
    await expect(
      downloadAndPersistToNative({
        url: 'https://example.test/pack.gguf',
        packId: 'llm-qwen3-4b-q4',
        expectedSha256: 'deadbeef' + SHA.slice(8),
        totalBytes: PAYLOAD.byteLength,
        plugin: bridge,
        fetchFn: fakeFetchReturning([PAYLOAD]),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ChecksumMismatch, retryable: true });
    expect(bridge.methodCalls('persistCommit')).toBe(0);
    expect(bridge.files.has('llm-qwen3-4b-q4')).toBe(false);
  });
});

describe('ModelStore streaming threshold routing (>= 500 MB -> native stream, below -> #46 buffer path)', () => {
  const PAYLOAD = new TextEncoder().encode('pack-payload');
  const SHA = sha256Hex(PAYLOAD);

  function fetchSpy(throws: boolean): { fetchFn: typeof fetch; state: { calls: number } } {
    const state = { calls: 0 };
    const fetchFn = (async () => {
      state.calls += 1;
      if (throws) throw new TypeError('network down');
      return new Response(PAYLOAD.slice(), { status: 200 });
    }) as unknown as typeof fetch;
    return { fetchFn, state };
  }

  function sinkSpy(metaBytes: number | null) {
    const state = { invocations: 0 };
    const sink = async (args: { pack: ModelPackDescriptor }) => {
      state.invocations += 1;
      if (metaBytes === null) return null;
      return { id: args.pack.id, sha256: args.pack.sha256, bytes: metaBytes, installedAt: 1 };
    };
    return { sink, state };
  }

  it('499 MB (below the threshold): the sink is NOT invoked — the #46 buffer path runs', async () => {
    const { fetchFn, state: fetchState } = fetchSpy(true); // fails fast: avoids the 499 MiB preallocation
    const { sink, state: sinkState } = sinkSpy(1);
    const store = new ModelStore(new FakePackCache(), new Downloader(fetchFn), null, sink);
    await expect(
      store.install(fakePack(499 * MiB, SHA)),
    ).rejects.toMatchObject({ code: ErrorCode.NetworkOffline });
    expect(sinkState.invocations).toBe(0);
    expect(fetchState.calls).toBe(1); // the buffer path attempted the fetch
  });

  it('500 MB (at the threshold): the sink IS invoked, the fetch is NOT, and the web cache adopts META ONLY', async () => {
    const { fetchFn, state: fetchState } = fetchSpy(true);
    const { sink, state: sinkState } = sinkSpy(2497280256);
    const cache = new FakePackCache();
    const store = new ModelStore(cache, new Downloader(fetchFn), null, sink);
    const meta = await store.install(fakePack(STREAM_TO_NATIVE_THRESHOLD_BYTES, SHA));
    expect(sinkState.invocations).toBe(1);
    expect(fetchState.calls).toBe(0); // never touched the network through the buffer path
    expect(meta).toMatchObject({ id: 'llm-qwen3-4b-q4', bytes: 2497280256 });
    const keys = await cache.keys();
    expect(keys).toContain('meta:llm-qwen3-4b-q4');
    expect(keys).not.toContain('pack:llm-qwen3-4b-q4'); // NO web bytes (#49 lesson)
  });

  it('sink not applicable (null — e.g. no native plugin): falls back to the #46 buffer path', async () => {
    const { fetchFn, state: fetchState } = fetchSpy(false);
    const { sink, state: sinkState } = sinkSpy(null);
    const cache = new FakePackCache();
    const store = new ModelStore(cache, new Downloader(fetchFn), null, sink);
    const meta = await store.install(fakePack(STREAM_TO_NATIVE_THRESHOLD_BYTES, SHA));
    expect(sinkState.invocations).toBe(1);
    expect(fetchState.calls).toBe(1); // buffer path took over
    expect(await cache.get('pack:llm-qwen3-4b-q4')).toEqual(PAYLOAD); // web bytes installed as before
    expect(meta.sha256).toBe(SHA);
  });

  it('a native-only adopted pack is AVAILABLE to the #49 adopt flow (meta + nativeModelStatus gate, no web bytes)', async () => {
    // Minimal stub: the sink's end state is "file persisted natively" — the
    // availability gate reads ONLY meta + nativeModelStatus (never bytes).
    const stubBridge = {
      isSupported: async () => ({ supported: true }),
      nativeModelStatus: async (o: { packId: string; sha256?: string }) => ({
        persisted: true,
        path: `/Models/${o.packId}.gguf`,
        bytes: PAYLOAD.byteLength,
        sha256Matches: true,
      }),
    };
    const { sink } = {
      sink: async (args: { pack: ModelPackDescriptor }) => {
        return { id: args.pack.id, sha256: args.pack.sha256, bytes: args.pack.bytes, installedAt: 1 };
      },
    };
    const cache = new FakePackCache();
    const store = new ModelStore(cache, new Downloader(), null, sink);
    setLlamaCppBridgeForTests(stubBridge as never);
    resetNativeLlamaProbeForTests();
    try {
      await store.install(fakePack(STREAM_TO_NATIVE_THRESHOLD_BYTES, SHA));
      expect(await store.load('llm-qwen3-4b-q4')).toBeUndefined(); // no web bytes
      expect(await nativeLlmPackAvailable(store, 'llm-qwen3-4b-q4')).toBe(true);
    } finally {
      setLlamaCppBridgeForTests(undefined);
      resetNativeLlamaProbeForTests();
    }
  });
});

describe('defaultStreamToNativeInstall (production sink)', () => {
  const PAYLOAD = makePayload(2 * MiB);
  const SHA = createHash('sha256').update(PAYLOAD).digest('hex');

  beforeEach(() => {
    resetNativeLlamaProbeForTests();
  });
  afterEach(() => {
    setLlamaCppBridgeForTests(undefined);
    resetNativeLlamaProbeForTests();
    vi.unstubAllGlobals();
  });

  it('no native plugin -> null (ModelStore falls back to the buffer path)', async () => {
    setLlamaCppBridgeForTests(null);
    const meta = await defaultStreamToNativeInstall({ pack: fakePack(600 * MiB, SHA) });
    expect(meta).toBeNull();
  });

  it('native plugin + not yet persisted: streams the body into the bridge and returns the meta', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    vi.stubGlobal('fetch', (async () => new Response(PAYLOAD.slice(), { status: 200 })) as unknown as typeof fetch);
    const progress: number[] = [];
    const meta = await defaultStreamToNativeInstall({
      pack: fakePack(PAYLOAD.byteLength, SHA),
      onProgress: (p) => progress.push(p.fraction),
    });
    expect(meta).toMatchObject({ id: 'llm-qwen3-4b-q4', sha256: SHA, bytes: PAYLOAD.byteLength });
    expect(bridge.methodCalls('persistCommit')).toBe(1);
    expect(sha256Hex(bridge.files.get('llm-qwen3-4b-q4')!)).toBe(SHA);
    expect(progress[progress.length - 1]).toBeCloseTo(1, 5);
  });

  it('already persisted natively: adopts WITHOUT re-downloading (fetch never called)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set('llm-qwen3-4b-q4', PAYLOAD);
    bridge.sidecar.set('llm-qwen3-4b-q4', SHA);
    setLlamaCppBridgeForTests(bridge);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy as unknown as typeof fetch);
    const meta = await defaultStreamToNativeInstall({ pack: fakePack(PAYLOAD.byteLength, SHA) });
    expect(meta).toMatchObject({ id: 'llm-qwen3-4b-q4', sha256: SHA, bytes: PAYLOAD.byteLength });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bridge.methodCalls('persistCommit')).toBe(0);
  });
});
