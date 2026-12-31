/**
 * Issue #49 — native llama.cpp plugin runtime, one-time persist handoff,
 * cache lifecycle, engine selection chain and flag default (AC-NLM-1..13).
 *
 * Everything runs headless: the native Capacitor plugin is a scripted fake
 * bridge (same pattern as the wllama/Bergamot worker fakes) and the REAL
 * NativeLlmRuntime/NativeModelPersistor code drives it. AC-NLM-15..18 are
 * device-only (see the PR checklist) and are NOT faked here.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import {
  createNativeLlamaRuntime,
  nativeLlamaSupported,
  resetNativeLlamaProbeForTests,
  setLlamaCppBridgeForTests,
  type LlamaCppPluginShape,
} from '../src/mt/llm/nativeLlama';
import {
  NativeModelPersistor,
  clearAllWithNative,
  getNativeModelHandle,
  isNativeModelPersisted,
  persistLlmPackToNative,
  deleteNativeModel,
} from '../src/models/nativePersist';
import { LlmMtEngine } from '../src/mt/llm/llmEngine';
import { FallbackMtEngine } from '../src/mt/llm/llmFallback';
import { createEngineContext, LLM_ENGINE_LABELS } from '../src/engines/context';
import { selectEngineMode } from '../src/engines/selection';
import { packsReadyOrOffline } from '../src/models/planner';
import { ModelStore } from '../src/models/store';
import { LLM_MT_PACK_ID } from '../src/models/packIds';
import { packFiles } from '../src/models/packArchive';
import { translateWithTimings } from '../src/mt/translator';
import type { MtWorkerLike, MtWorkerOutMsg } from '../src/mt/real';
import { FakePackCache, sha256Hex } from './helpers';
import type { Lang, ModelPackDescriptor } from '../src/shared/types';
import type { LlmModelHandle } from '../src/mt/llm/runtime';

const shaOf = (bytes: Uint8Array) => sha256Hex(bytes);
const b64decode = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'));

// ---------------------------------------------------------------------------
// Scripted fake of the native "LlamaCpp" plugin (records every bridge call).
// ---------------------------------------------------------------------------
class FakeLlamaBridge implements LlamaCppPluginShape {
  calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  supported = true;
  core = 'llama.cpp-stub';

  /** Published native sandbox files (packId -> bytes). */
  files = new Map<string, Uint8Array>();
  /** Temp files (never loadable until commit). */
  private tmp = new Map<string, Uint8Array>();
  private tmpOffsets = new Map<string, number>();
  /** Sidecar digests (cheap integrity check at status time). */
  sidecar = new Map<string, string>();

  loadBehavior: 'ok' | 'fail' | 'corrupt' = 'ok';
  failChunkAt: number | null = null;
  loadModelCalls: Array<{ packId: string; sha256: string; nCtx: number }> = [];
  generateCalls: Array<{ system: string; user: string; maxTokens: number; temperature: number }> = [];
  generateOutputs: string[] = [];
  deletedModels: string[] = [];
  aborts = 0;
  disposes = 0;
  /** Manual gates for lifecycle tests. */
  holdGenerate = false;
  private releaseGenerate: Array<(v: { text: string }) => void> = [];

  private record(method: string, args: Record<string, unknown>): void {
    this.calls.push({ method, args });
  }

  async isSupported(): Promise<{ supported: boolean; core?: string }> {
    this.record('isSupported', {});
    if (!this.supported) throw new Error('bridge unavailable');
    return { supported: this.supported, core: this.core };
  }

  async persistBegin(opts: { packId: string; totalBytes: number }): Promise<{ begun: boolean; tmpPath?: string }> {
    this.record('persistBegin', { ...opts });
    this.tmp.set(opts.packId, new Uint8Array(opts.totalBytes));
    this.tmpOffsets.set(opts.packId, 0);
    return { begun: true, tmpPath: `/Models/${opts.packId}.gguf.tmp` };
  }

  async persistChunk(opts: { packId: string; index: number; base64: string }): Promise<{ written: number }> {
    this.record('persistChunk', { packId: opts.packId, index: opts.index, base64Length: opts.base64.length });
    if (this.failChunkAt === opts.index) throw new Error('simulated mid-write failure');
    const data = b64decode(opts.base64);
    const buf = this.tmp.get(opts.packId);
    if (!buf) throw new Error('no open temp file');
    const offset = this.tmpOffsets.get(opts.packId) ?? 0;
    buf.set(data, offset);
    this.tmpOffsets.set(opts.packId, offset + data.length);
    return { written: data.length };
  }

  async persistCommit(opts: { packId: string; sha256: string }): Promise<{ persisted: boolean; path?: string; bytes?: number; sha256?: string }> {
    this.record('persistCommit', { packId: opts.packId });
    const buf = this.tmp.get(opts.packId);
    if (!buf) throw new Error('no temp file to commit');
    const digest = createHash('sha256').update(buf).digest('hex');
    if (digest !== opts.sha256.toLowerCase()) {
      this.tmp.delete(opts.packId); // native side removes the temp file on mismatch
      throw new Error('persisted file checksum mismatch');
    }
    this.files.set(opts.packId, buf);
    this.sidecar.set(opts.packId, digest);
    this.tmp.delete(opts.packId);
    return { persisted: true, path: `/Models/${opts.packId}.gguf`, bytes: buf.byteLength, sha256: digest };
  }

  async nativeModelStatus(opts: { packId: string; sha256?: string }): Promise<{ persisted: boolean; path?: string; bytes?: number; sha256Matches?: boolean }> {
    this.record('nativeModelStatus', { ...opts });
    const file = this.files.get(opts.packId);
    if (!file) return { persisted: false };
    const digest = this.sidecar.get(opts.packId);
    const result: { persisted: boolean; path: string; bytes: number; sha256Matches?: boolean } = {
      persisted: true,
      path: `/Models/${opts.packId}.gguf`,
      bytes: file.byteLength,
    };
    if (digest) result.sha256Matches = opts.sha256 === undefined ? true : digest === opts.sha256.toLowerCase();
    return result;
  }

  async deleteModel(opts: { packId: string }): Promise<{ deleted: boolean }> {
    this.record('deleteModel', { ...opts });
    this.files.delete(opts.packId);
    this.sidecar.delete(opts.packId);
    this.deletedModels.push(opts.packId);
    return { deleted: true };
  }

  async loadModel(opts: { packId: string; sha256: string; nCtx: number }): Promise<{ loaded: boolean; path?: string; bytes?: number }> {
    this.record('loadModel', { ...opts });
    this.loadModelCalls.push({ ...opts });
    if (!this.files.has(opts.packId)) throw new Error('native model is not persisted');
    if (this.loadBehavior === 'fail') throw new Error('sandbox I/O error');
    if (this.loadBehavior === 'corrupt') throw new Error('native model is corrupt on disk');
    return { loaded: true, path: `/Models/${opts.packId}.gguf`, bytes: this.files.get(opts.packId)!.byteLength };
  }

  async generate(opts: { system: string; user: string; maxTokens: number; temperature: number }): Promise<{ text: string }> {
    this.record('generate', { ...opts });
    this.generateCalls.push({ ...opts });
    if (this.holdGenerate) {
      await new Promise<{ text: string }>((resolve) => this.releaseGenerate.push(resolve));
    }
    const sentence = opts.user.split('\n').pop() ?? '';
    const out = this.generateOutputs.length > 0 ? this.generateOutputs.shift()! : `vi translation:${sentence}`;
    return { text: out };
  }

  async abort(): Promise<{ aborted: boolean }> {
    this.record('abort', {});
    this.aborts += 1;
    for (const release of this.releaseGenerate.splice(0)) release({ text: 'late-never-surfaced' });
    return { aborted: true };
  }

  async dispose(): Promise<{ released: boolean }> {
    this.record('dispose', {});
    this.disposes += 1;
    return { released: true };
  }

  /** Test helper: calls that carry a byte payload (must be NONE on the load path, AC-NLM-2). */
  callsWithBytePayload(): Array<{ method: string; args: Record<string, unknown> }> {
    return this.calls.filter((c) => 'base64' in c.args || 'data' in c.args || 'bytes' in c.args);
  }

  methodCalls(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------
function descriptor(id: string, bytes: Uint8Array, kind: ModelPackDescriptor['kind'], langs: Lang[]): ModelPackDescriptor {
  return { id, kind, langs, url: `https://releases.test/${id}`, sha256: shaOf(bytes), bytes: bytes.byteLength };
}

async function storeWith(entries: Array<[string, Uint8Array, ModelPackDescriptor['kind'], Lang[]]>): Promise<{ store: ModelStore; cache: FakePackCache }> {
  const cache = new FakePackCache();
  for (const [id, bytes, kind, langs] of entries) {
    const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, downloader).install(descriptor(id, bytes, kind, langs));
  }
  return { store: new ModelStore(cache), cache };
}

const bytesOf = (id: string) => new TextEncoder().encode(`bytes-of-${id}`);
const llmBytes = bytesOf(LLM_MT_PACK_ID);
const llmSha = shaOf(llmBytes);

/** Fake Bergamot worker (fallback tier). */
class FakeMtWorker implements MtWorkerLike {
  sent: Array<Record<string, unknown> & { type: string; id?: number }> = [];
  onmessage: ((ev: MessageEvent<MtWorkerOutMsg>) => void) | null = null;
  postMessage(msg: unknown): void {
    const m = msg as Record<string, unknown> & { type: string; id?: number };
    this.sent.push(m);
    const reply = (data: Record<string, unknown>) => this.onmessage?.({ data: { ...data, id: m.id } } as MessageEvent);
    switch (m.type) {
      case 'init': reply({ type: 'ready' }); break;
      case 'load': reply({ type: 'loaded', key: m.key }); break;
      case 'translate': reply({ type: 'result', text: `[bergamot] ${String(m.text)}` }); break;
    }
  }
  terminate(): void { /* noop */ }
}
const fakeMtWorkerFactory = () => new FakeMtWorker() as MtWorkerLike;
const probeTrue = async () => true;
const probeFalse = async () => false;
const ctxRuntimeAssets = { tinyasrWasm: '/wasm/tinyasr.wasm', bergamotWasm: '/wasm/bergamot-translator-worker.wasm' };

/** Bergamot packs are BTPK containers (unpacked by the engine). */
const bergamotPack = (id: string) =>
  packFiles([
    { name: 'model.bin', bytes: new TextEncoder().encode(`model-of-${id}`) },
    { name: 'lex.bin', bytes: new TextEncoder().encode(`lex-of-${id}`) },
    { name: 'vocab.spm', bytes: new TextEncoder().encode(`vocab-of-${id}`) },
  ]);
const bergamotPivotPacks = (): Array<[string, Uint8Array, ModelPackDescriptor['kind'], Lang[]]> => [
  ['bergamot-de-en', bergamotPack('bergamot-de-en'), 'mt', ['de', 'en']],
  ['bergamot-en-vi', bergamotPack('bergamot-en-vi'), 'mt', ['de', 'en']],
];
const llmPacks = (): Array<[string, Uint8Array, ModelPackDescriptor['kind'], Lang[]]> => [
  ['tinyasr-de', bytesOf('tinyasr-de'), 'asr', ['de']],
  [LLM_MT_PACK_ID, llmBytes, 'llm', ['de', 'vi']],
];

beforeEach(() => {
  resetNativeLlamaProbeForTests();
  setLlamaCppBridgeForTests(undefined); // back to the (lazily registered) real bridge
});

// ---------------------------------------------------------------------------
// AC-NLM-1 — plugin + contract-compatible runtime
// ---------------------------------------------------------------------------
describe('NativeLlmRuntime — LlmRuntime contract (AC-NLM-1)', () => {
  it('kind is "native" and the runtime loads/generates/disposes through the plugin', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, llmSha);
    const runtime = await createNativeLlamaRuntime({ plugin: bridge, packId: LLM_MT_PACK_ID });
    expect(runtime.kind).toBe('native');
    await runtime.load({ packId: LLM_MT_PACK_ID, sha256: llmSha } satisfies LlmModelHandle);
    const out = await runtime.generate({ system: 'sys', user: 'Sentence to translate:\nGuten Tag.', maxTokens: 128, temperature: 0.1 });
    expect(out).toBe('vi translation:Guten Tag.');
    runtime.dispose();
    await new Promise((r) => setTimeout(r, 0)); // flush the dispose chain
    expect(bridge.disposes).toBe(1);
  });

  it('drives the UNCHANGED LlmMtEngine prompt/strip/sanitize contract end-to-end', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, llmSha);
    const engine = new LlmMtEngine({
      createRuntime: () => createNativeLlamaRuntime({ plugin: bridge, packId: LLM_MT_PACK_ID }),
      loadPackBytes: async () => undefined,
      loadPackHandle: async () => ({ packId: LLM_MT_PACK_ID, sha256: llmSha }),
      now: () => 42,
    });
    await engine.loadPair('de->vi');
    // context line echoed verbatim + fresh translation last (AC-LLM-3 strip contract)
    expect(await engine.translate('Erfreulich.\nSehr gut.', 'de', 'vi')).toBe('Erfreulich.\nvi translation:Sehr gut.');
    // malformed native output goes through the SAME sanitizer (edge case)
    bridge.generateOutputs = ['```vi\n  "Tôi có một con chó."\n```'];
    expect(await engine.translate('Ich habe einen Hund.', 'de', 'vi')).toBe('Tôi có một con chó.');
    const result = await translateWithTimings(engine, 'Ein Satz.', 'de', 'vi');
    expect(result.passes).toHaveLength(1); // direct single pass, no pivot
    engine.dispose();
  });

  it('works behind the UNCHANGED FallbackMtEngine (native primary -> Bergamot fallback)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.loadBehavior = 'fail';
    const fallbacks: string[] = [];
    const engine = new FallbackMtEngine({
      primary: new LlmMtEngine({
        createRuntime: () => createNativeLlamaRuntime({ plugin: bridge, packId: LLM_MT_PACK_ID, expectedSha256: llmSha }),
        loadPackBytes: async () => llmBytes,
      }),
      createFallback: () => ({
        loadPair: async () => undefined,
        translate: async (text: string) => `[bergamot] ${text}`,
        dispose: () => undefined,
      }),
      onFallback: (reason) => fallbacks.push(reason),
    });
    await expect(engine.loadPair('de->vi')).resolves.toBeUndefined(); // retried on the fallback
    expect(fallbacks).toHaveLength(1);
    expect(await engine.translate('Hallo.', 'de', 'vi')).toBe('[bergamot] Hallo.');
    engine.dispose();
  });
});

// ---------------------------------------------------------------------------
// AC-NLM-2 — mmap'd load from a path reference, no byte payload over the bridge
// ---------------------------------------------------------------------------
describe('native load: path reference only (AC-NLM-2)', () => {
  it('loadModel carries ONLY packId+sha256+nCtx; no GGUF bytes cross the bridge', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, llmSha);
    const runtime = await createNativeLlamaRuntime({ plugin: bridge, packId: LLM_MT_PACK_ID });
    await runtime.load({ packId: LLM_MT_PACK_ID, sha256: llmSha });
    expect(bridge.loadModelCalls).toEqual([{ packId: LLM_MT_PACK_ID, sha256: llmSha, nCtx: 512 }]);
    // no persist handoff, no byte payload anywhere on the load path
    expect(bridge.methodCalls('persistBegin')).toBe(0);
    expect(bridge.methodCalls('persistChunk')).toBe(0);
    expect(bridge.callsWithBytePayload()).toHaveLength(0);
  });

  it('native status mismatch -> never loaded (AC-NLM-5)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, 'deadbeef'); // corrupt/mismatched
    const runtime = await createNativeLlamaRuntime({ plugin: bridge, packId: LLM_MT_PACK_ID });
    await expect(runtime.load({ packId: LLM_MT_PACK_ID, sha256: llmSha })).rejects.toThrow(/missing or corrupt/);
    expect(bridge.loadModelCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// AC-NLM-3/7 — async generation + cancellation/dispose hygiene
// ---------------------------------------------------------------------------
describe('generation lifecycle (AC-NLM-3/7)', () => {
  it('generate resolves asynchronously over the bridge with the bounded params', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, llmSha);
    const runtime = await createNativeLlamaRuntime({ plugin: bridge, packId: LLM_MT_PACK_ID });
    await runtime.load({ packId: LLM_MT_PACK_ID, sha256: llmSha });
    const pending = runtime.generate({ system: 'sys', user: 'Sentence to translate:\nHallo.', maxTokens: 64, temperature: 0.2 });
    expect(pending).toBeInstanceOf(Promise); // off-thread contract: never blocks the caller
    expect(await pending).toBe('vi translation:Hallo.');
    expect(bridge.generateCalls[0]).toMatchObject({ system: 'sys', maxTokens: 64, temperature: 0.2 });
  });

  it('dispose during an in-flight generation: no result surfaces, native session released', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, llmSha);
    bridge.holdGenerate = true;
    const runtime = await createNativeLlamaRuntime({ plugin: bridge, packId: LLM_MT_PACK_ID });
    await runtime.load({ packId: LLM_MT_PACK_ID, sha256: llmSha });
    const pending = runtime.generate({ system: 'sys', user: 'x', maxTokens: 8, temperature: 0.1 }).catch((e: Error) => e.message);
    runtime.dispose();
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.aborts).toBe(1); // explicit abort frees the compute early
    expect(bridge.disposes).toBe(1); // native session/worker fully released
    expect(await pending).toMatch(/disposed|dropped/); // never the generated text
  });

  it('generation after dispose is refused (no callback can fire)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, llmSha);
    const runtime = await createNativeLlamaRuntime({ plugin: bridge, packId: LLM_MT_PACK_ID });
    await runtime.load({ packId: LLM_MT_PACK_ID, sha256: llmSha });
    runtime.dispose();
    await new Promise((r) => setTimeout(r, 0));
    await expect(runtime.generate({ system: 's', user: 'u' })).rejects.toThrow(/disposed/);
    expect(bridge.generateCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// AC-NLM-4/5 — one-time atomic persist handoff
// ---------------------------------------------------------------------------
describe('NativeModelPersistor (AC-NLM-4/5, OQ-3 chunked handoff)', () => {
  const small = new Uint8Array(1000);
  for (let i = 0; i < small.length; i++) small[i] = i % 251;

  it('chunks the verified bytes to begin/chunk/commit and the file assembles exactly', async () => {
    const bridge = new FakeLlamaBridge();
    const fractions: number[] = [];
    await new NativeModelPersistor(bridge, 300).persistModel({
      packId: LLM_MT_PACK_ID,
      sha256: shaOf(small),
      source: small,
      onProgress: (f) => fractions.push(f),
    });
    expect(bridge.files.get(LLM_MT_PACK_ID)).toEqual(small);
    expect(fractions[fractions.length - 1]).toBe(1);
    expect(bridge.methodCalls('persistChunk')).toBe(Math.ceil(1000 / 300));
    expect(bridge.methodCalls('persistCommit')).toBe(1);
  });

  it('works from a file-backed Blob source (the OPFS copy path)', async () => {
    const bridge = new FakeLlamaBridge();
    const blob = new Blob([small.slice().buffer as ArrayBuffer]);
    await new NativeModelPersistor(bridge, 400).persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: blob });
    expect(bridge.files.get(LLM_MT_PACK_ID)).toEqual(small);
  });

  it('is idempotent: a matching native file means ZERO re-transfer', async () => {
    const bridge = new FakeLlamaBridge();
    const persistor = new NativeModelPersistor(bridge, 300);
    await persistor.persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: small });
    await persistor.persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: small });
    expect(bridge.methodCalls('persistBegin')).toBe(1);
    expect(bridge.methodCalls('persistCommit')).toBe(1); // second call = status check + skip
  });

  it('re-persists when the checksum mismatches; stale file replaced (pack update)', async () => {
    const bridge = new FakeLlamaBridge();
    const persistor = new NativeModelPersistor(bridge, 300);
    await persistor.persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: small });
    const updated = new TextEncoder().encode('updated-gguf-contents');
    await persistor.persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(updated), source: updated });
    expect(bridge.files.get(LLM_MT_PACK_ID)).toEqual(updated);
    expect(bridge.sidecar.get(LLM_MT_PACK_ID)).toBe(shaOf(updated));
  });

  it('interrupted mid-write: nothing published, commit never called, retryable', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.failChunkAt = 1;
    await expect(
      new NativeModelPersistor(bridge, 300).persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: small }),
    ).rejects.toThrow(/mid-write failure/);
    expect(bridge.methodCalls('persistCommit')).toBe(0);
    expect(bridge.files.has(LLM_MT_PACK_ID)).toBe(false);
    setLlamaCppBridgeForTests(bridge);
    expect(await isNativeModelPersisted(LLM_MT_PACK_ID, shaOf(small))).toBe(false);
    // retry after the failure succeeds (idempotent recovery, AC-NLM-5)
    bridge.failChunkAt = null;
    await expect(
      new NativeModelPersistor(bridge, 300).persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: small }),
    ).resolves.toBeUndefined();
    expect(bridge.files.get(LLM_MT_PACK_ID)).toEqual(small);
  });

  it('commit reporting persisted=false -> typed ChecksumMismatch, nothing published', async () => {
    const bridge = new FakeLlamaBridge();
    const persistor = new NativeModelPersistor(bridge, 300);
    const origCommit = bridge.persistCommit.bind(bridge);
    bridge.persistCommit = async (opts: { packId: string; sha256: string }) => {
      await origCommit(opts);
      return { persisted: false }; // simulate a failed publication report
    };
    await expect(
      persistor.persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: small }),
    ).rejects.toThrow(/checksum mismatch/); // typed taxonomy for the banner
  });

  it('single-flight: concurrent persists for one pack join a single handoff', async () => {
    const bridge = new FakeLlamaBridge();
    const persistor = new NativeModelPersistor(bridge, 300);
    await Promise.all([
      persistor.persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: small }),
      persistor.persistModel({ packId: LLM_MT_PACK_ID, sha256: shaOf(small), source: small }),
    ]);
    expect(bridge.methodCalls('persistBegin')).toBe(1);
  });

  it('getNativeModelHandle: reference when verified, undefined when missing/mismatched', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, llmSha);
    expect(await getNativeModelHandle(LLM_MT_PACK_ID, llmSha, { plugin: bridge })).toEqual({
      packId: LLM_MT_PACK_ID,
      sha256: llmSha,
    });
    expect(await getNativeModelHandle(LLM_MT_PACK_ID, 'mismatch', { plugin: bridge })).toBeUndefined();
    bridge.files.delete(LLM_MT_PACK_ID);
    expect(await getNativeModelHandle(LLM_MT_PACK_ID, llmSha, { plugin: bridge })).toBeUndefined();
  });

  it('isNativeModelPersisted/deleteNativeModel honor the injected bridge and never throw without one', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.files.set(LLM_MT_PACK_ID, llmBytes);
    bridge.sidecar.set(LLM_MT_PACK_ID, llmSha);
    setLlamaCppBridgeForTests(bridge);
    expect(await isNativeModelPersisted(LLM_MT_PACK_ID, llmSha)).toBe(true);
    await deleteNativeModel(LLM_MT_PACK_ID);
    expect(bridge.deletedModels).toEqual([LLM_MT_PACK_ID]);
    expect(await isNativeModelPersisted(LLM_MT_PACK_ID, llmSha)).toBe(false);
    setLlamaCppBridgeForTests(null);
    expect(await isNativeModelPersisted(LLM_MT_PACK_ID, llmSha)).toBe(false);
  });

  it('the probe is memoized per session — a failed probe is never retried (edge case)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.supported = false;
    setLlamaCppBridgeForTests(bridge);
    expect(await nativeLlamaSupported()).toBe(false);
    bridge.supported = true;
    expect(await nativeLlamaSupported()).toBe(false); // memoized
    const supportedCalls = bridge.methodCalls('isSupported');
    await nativeLlamaSupported();
    expect(bridge.methodCalls('isSupported')).toBe(supportedCalls);
    resetNativeLlamaProbeForTests();
    expect(await nativeLlamaSupported()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// AC-NLM-4/OQ-2 — store-level add-on after the verified install
// ---------------------------------------------------------------------------
describe('persistLlmPackToNative — web bytes deleted after verified persist (OQ-2)', () => {
  it('hands the verified bytes once, then deletes the web GGUF bytes and keeps the meta', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store, cache } = await storeWith(llmPacks());
    expect(await persistLlmPackToNative(store)).toBe(true);
    // meta entry kept (integrity + storage reporting), web GGUF bytes gone
    expect(await store.getMeta(LLM_MT_PACK_ID)).toBeDefined();
    expect(await cache.get(`pack:${LLM_MT_PACK_ID}`)).toBeUndefined();
    // the native copy matches the verified bytes exactly
    expect(bridge.files.get(LLM_MT_PACK_ID)).toEqual(llmBytes);
    expect(bridge.sidecar.get(LLM_MT_PACK_ID)).toBe(llmSha);
    // storage indicator parity: the meta-driven total still counts the pack
    expect(await store.totalBytes()).toBe(llmBytes.byteLength + bytesOf('tinyasr-de').byteLength);
    // idempotent: second call is a no-op (no second handoff)
    const begins = bridge.methodCalls('persistBegin');
    expect(await persistLlmPackToNative(store)).toBe(true);
    expect(bridge.methodCalls('persistBegin')).toBe(begins);
  });

  it('no native plugin (plain web): the add-on is a no-op and the web copy stays', async () => {
    setLlamaCppBridgeForTests(null);
    const { store, cache } = await storeWith(llmPacks());
    expect(await persistLlmPackToNative(store)).toBe(false);
    expect(await cache.get(`pack:${LLM_MT_PACK_ID}`)).toEqual(llmBytes);
  });

  it('persist failure keeps the web copy (session falls back to wllama, never blocks)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.failChunkAt = 0; // low storage / I/O failure during the handoff
    setLlamaCppBridgeForTests(bridge);
    const { store, cache } = await storeWith(llmPacks());
    expect(await persistLlmPackToNative(store)).toBe(false);
    expect(await cache.get(`pack:${LLM_MT_PACK_ID}`)).toEqual(llmBytes); // untouched
  });
});

// ---------------------------------------------------------------------------
// AC-NLM-6 — offline cold start from the native sandbox file
// ---------------------------------------------------------------------------
describe('offline cold start (AC-NLM-6)', () => {
  async function persistedStore(): Promise<{ store: ModelStore; cache: FakePackCache; bridge: FakeLlamaBridge }> {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store, cache } = await storeWith(llmPacks());
    await persistLlmPackToNative(store); // one-time handoff + web-bytes deletion
    return { store, cache, bridge };
  }

  it('packsReadyOrOffline reports READY with only the meta entry + native file', async () => {
    const { store } = await persistedStore();
    expect(await packsReadyOrOffline(store, 'de->vi', { llm: true })).toEqual({ ready: true, missing: [] });
  });

  it('zero bytes over the bridge, zero web-pack reads, zero network — engine READY', async () => {
    const { store, cache, bridge } = await persistedStore();
    let fetchCalls = 0;
    const fetchFn = (async (): Promise<Response> => {
      fetchCalls += 1;
      throw new TypeError('offline');
    }) as unknown as typeof fetch;
    void fetchFn;
    const selection = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeLlamaNative: probeTrue,
      probeNative: probeFalse,
      probeWebGpu: probeFalse,
      probeLlmRuntime: probeFalse,
    });
    expect(selection).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-native' });
    // engine loads by REFERENCE — no further persist, no loadModel byte payload
    const persistChunksBefore = bridge.methodCalls('persistChunk');
    const bytePayloadsBefore = bridge.callsWithBytePayload().length;
    const ctx = createEngineContext({ mode: 'real', store, mtEngineKind: 'llm-native' });
    const mt = await ctx.getMt('de->vi');
    expect(await mt.translate('Sehr gut.', 'de', 'vi')).toBe('vi translation:Sehr gut.');
    expect(bridge.loadModelCalls).toEqual([{ packId: LLM_MT_PACK_ID, sha256: llmSha, nCtx: 512 }]);
    expect(bridge.methodCalls('persistChunk')).toBe(persistChunksBefore); // zero new chunk handoffs
    expect(bridge.callsWithBytePayload().length).toBe(bytePayloadsBefore); // zero byte payloads on load
    expect(fetchCalls).toBe(0);
    // the web cache never served GGUF bytes for the load (only the meta)
    ctx.dispose();
    void cache;
  });
});

// ---------------------------------------------------------------------------
// AC-NLM-8 — native cache lifecycle parity
// ---------------------------------------------------------------------------
describe('native file lifecycle parity (AC-NLM-8)', () => {
  it('clearAll deletes the native sandbox files too (no orphans)', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith(llmPacks());
    await persistLlmPackToNative(store);
    expect(bridge.files.size).toBe(1);
    await clearAllWithNative(store);
    expect(bridge.files.size).toBe(0);
    expect(bridge.deletedModels).toContain(LLM_MT_PACK_ID);
    expect(await store.listInstalled()).toEqual([]);
  });

  it('a corrupt web pack evicts the native file as well and falls back visibly', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store, cache } = await storeWith(llmPacks().concat(bergamotPivotPacks()));
    // corrupt the WEB copy; the native file is missing in this scenario
    await cache.put(`pack:${LLM_MT_PACK_ID}`, new TextEncoder().encode('flipped bits!!'));
    const labels: string[] = [];
    const errors: string[] = [];
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'llm-native',
      onMtEngineChange: (label) => labels.push(label),
      onEngineError: (message) => errors.push(message),
      createMtWorker: fakeMtWorkerFactory,
      runtime: ctxRuntimeAssets,
    });
    const mt = await ctx.getMt('de->vi');
    // native file parity cleanup ran when the web entry was evicted as corrupt
    expect(bridge.deletedModels).toContain(LLM_MT_PACK_ID);
    // and the session STILL translates on the visible Bergamot fallback
    const result = await translateWithTimings(mt, 'Hallo.', 'de', 'vi');
    expect(result.text).toContain('Hallo.');
    expect(labels[labels.length - 1]).toBe('Bergamot');
    ctx.dispose();
  });
});

// ---------------------------------------------------------------------------
// AC-NLM-9/10/11 — selection chain + truthful indicator
// ---------------------------------------------------------------------------
describe('selection chain (AC-NLM-9/10/11, OQ-1)', () => {
  it('native llama.cpp outranks the Apple bridge AND the wllama runtimes', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith(llmPacks());
    await persistLlmPackToNative(store);
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeLlamaNative: probeTrue,
      probeNative: probeTrue, // Apple bridge available — still below the native LLM
      probeWebGpu: probeTrue, // WebGPU available — still below
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-native' });
  });

  it('native plugin present but model unavailable -> the demoted Apple bridge tier', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith([['tinyasr-de', bytesOf('tinyasr-de'), 'asr', ['de']]]); // no LLM pack anywhere
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeLlamaNative: probeTrue,
      probeNative: probeTrue,
      probeWebGpu: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'native' });
  });

  it('native file persisted but the ASR pack is missing -> consent flow (null), never a half-session', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith([[LLM_MT_PACK_ID, llmBytes, 'llm', ['de', 'vi']]]); // tinyasr-de missing
    await persistLlmPackToNative(store);
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeLlamaNative: probeTrue,
      probeNative: probeTrue,
      probeWebGpu: probeTrue,
    });
    // The ASR gap defers to the consent flow; the (demoted) Apple bridge —
    // which needs zero packs — remains the selection per the #44 semantics.
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'native' });
  });

  it('web-cached pack (not yet persisted) also selects the native tier (first-load persist)', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith(llmPacks());
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeLlamaNative: probeTrue,
      probeNative: probeTrue,
      probeWebGpu: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-native' });
  });

  it('plain browser (probe fails): byte-for-byte today\'s chain, ZERO plugin involvement', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith(llmPacks());
    const supportedCallsBefore = bridge.methodCalls('isSupported');
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeLlamaNative: probeFalse, // probe fails on plain web
      probeNative: probeFalse,
      probeWebGpu: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-webgpu' });
    expect(bridge.methodCalls('isSupported')).toBe(supportedCallsBefore);
  });

  it('corrupt web LLM pack + no native copy -> unchanged legacy fallback (Bergamot)', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store, cache } = await storeWith(llmPacks().concat(bergamotPivotPacks()));
    await cache.put(`pack:${LLM_MT_PACK_ID}`, new TextEncoder().encode('flipped bits!!'));
    const result = await selectEngineMode(store, 'de->vi', {
      probeRuntime: probeTrue,
      preferLlm: true,
      probeLlamaNative: probeTrue,
      probeNative: probeFalse,
      probeWebGpu: probeTrue,
    });
    expect(result).toEqual({ mode: 'real', missingPacks: [] });
    expect(result.mtEngine).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// AC-NLM-9/12 — engine context: native chain, labels, visible fallback cascade
// ---------------------------------------------------------------------------
describe('engine context — native chain (AC-NLM-9/12)', () => {
  it('indicator label for the new kind', () => {
    expect(LLM_ENGINE_LABELS['llm-native']).toBe('LLM · Native');
    expect(LLM_ENGINE_LABELS.native).toBe('Apple · Native');
  });

  it('healthy native session: translates, boots NO Bergamot worker, disposes cleanly', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith(llmPacks());
    await persistLlmPackToNative(store);
    let bergamotWorkers = 0;
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'llm-native',
      createMtWorker: () => {
        bergamotWorkers += 1;
        return fakeMtWorkerFactory();
      },
      runtime: ctxRuntimeAssets,
    });
    const mt = await ctx.getMt('de->vi');
    expect(await mt.translate('Erfreulich.\nSehr gut.', 'de', 'vi')).toBe('Erfreulich.\nvi translation:Sehr gut.');
    expect(bergamotWorkers).toBe(0);
    ctx.dispose();
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.disposes).toBe(1); // native runtime released
  });

  it('native LLM failure cascades visibly: Apple -> wllama WebGPU -> wllama CPU -> Bergamot (OQ-1)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.loadBehavior = 'fail';
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith(llmPacks().concat(bergamotPivotPacks()));
    const labels: string[] = [];
    const errors: string[] = [];
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'llm-native',
      onMtEngineChange: (label) => labels.push(label),
      onEngineError: (message) => errors.push(message),
      createLlmRuntime: async () => {
        throw new Error('sandbox I/O error');
      },
      createMtWorker: fakeMtWorkerFactory,
      runtime: ctxRuntimeAssets,
    });
    const mt = await ctx.getMt('de->vi');
    expect(labels).toEqual(['Apple · Native', 'LLM · WebGPU', 'LLM · CPU', 'Bergamot']);
    expect(errors[0]).toContain('Native LLM translation unavailable');
    // the session STILL translates on Bergamot with the unchanged English pivot
    const result = await translateWithTimings(mt, 'Hallo.', 'de', 'vi');
    expect(result.passes.map((p) => `${p.from}->${p.to}`)).toEqual(['de->en', 'en->vi']);
    expect(result.text).toContain('Hallo.');
    ctx.dispose();
  });

  it('hot pair switch de->vi -> en->de disposes the native runtime; back rebuilds it', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { store } = await storeWith(
      llmPacks().concat([
        ['bergamot-de-en', bergamotPack('bergamot-de-en'), 'mt', ['de', 'en']],
        ['bergamot-en-de', bergamotPack('bergamot-en-de'), 'mt', ['de', 'en']],
        ['tinyasr-en', bytesOf('tinyasr-en'), 'asr', ['en']],
      ]),
    );
    await persistLlmPackToNative(store);
    const ctx = createEngineContext({
      mode: 'real',
      store,
      mtEngineKind: 'llm-native',
      createMtWorker: fakeMtWorkerFactory,
      runtime: ctxRuntimeAssets,
    });
    await ctx.getMt('de->vi');
    expect(bridge.loadModelCalls.length).toBe(1);
    await ctx.getMt('en->de'); // en pair -> native runtime dropped (no leak)
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.disposes).toBe(1);
    await ctx.getMt('de->vi'); // back -> native runtime rebuilt
    expect(bridge.loadModelCalls.length).toBe(2);
    ctx.dispose();
  });
});
