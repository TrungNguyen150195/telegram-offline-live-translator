/**
 * Shared fake of the native "LlamaCpp" Capacitor plugin for headless tests.
 */
import { createHash } from 'node:crypto';
import type { LlamaCppPluginShape } from '../src/mt/llm/nativeLlama';

const b64decode = (b64: string) => new Uint8Array(Buffer.from(b64, 'base64'));

// ---------------------------------------------------------------------------
// Scripted fake of the native "LlamaCpp" plugin (records every bridge call).
// ---------------------------------------------------------------------------
/**
 * Shared scripted fake of the native "LlamaCpp" plugin (records every bridge
 * call) — used by tests/native-llm.test.ts and tests/native-llm-offer.test.ts.
 */
export class FakeLlamaBridge implements LlamaCppPluginShape {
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

