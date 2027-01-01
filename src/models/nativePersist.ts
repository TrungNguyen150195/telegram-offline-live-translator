/**
 * Issue #49 — one-time native persist handoff + native cache lifecycle.
 *
 * Flow (OQ-2/OQ-3): the #46 streaming download verifies the GGUF INCREMENTALLY
 * and installs it into the web cache UNCHANGED. As an ADD-ON after that
 * verified install, on a device with the native llama.cpp plugin the verified
 * bytes are handed to the plugin EXACTLY ONCE (chunked base64, atomic
 * temp-file + rename persist), and afterwards the WEB GGUF bytes are deleted
 * — only the meta entry (sha256/bytes for integrity + storage reporting)
 * stays in the web cache. Every later load mmaps the native sandbox file
 * from disk with zero GGUF bytes over the bridge (AC-NLM-4/5/6).
 */
import { AppError, ErrorCode } from '../shared/errors';
import { diagLog } from '../shared/diag';
import { requiredLlmMtPackId } from './packIds';
import type { ModelStore } from './store';
import { getLlamaCppBridge, nativeLlamaSupported, type LlamaCppPluginShape } from '../mt/llm/nativeLlama';
import type { LlmModelHandle } from '../mt/llm/runtime';

/** Base64 chunk size over the bridge (OQ-3: chunked handoff, dev's choice). */
export const NATIVE_PERSIST_CHUNK_BYTES = 1 << 20; // 1 MiB

export interface NativePersistArgs {
  packId: string;
  /** Expected (already web-verified) SHA-256 of the GGUF. */
  sha256: string;
  /** Verified source bytes: the web-cached GGUF (buffer or OPFS-backed Blob). */
  source: Uint8Array | Blob;
  onProgress?: (fraction: number) => void;
}

/** base64 without Buffer — standard chunked btoa (works in node tests too). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
  }
  return btoa(binary);
}

async function blobChunkToBase64(blob: Blob, start: number, end: number): Promise<string> {
  const chunk = new Uint8Array(await blob.slice(start, end).arrayBuffer());
  return bytesToBase64(chunk);
}

/**
 * MODULE-LEVEL single-flight per pack id (edge case: concurrent loadPair
 * calls during a persist) — a second persist for the same pack joins the
 * in-flight chain instead of racing a second temp-file write. Native-side
 * state mutations are additionally serialized inside the plugin.
 */
const persistChains = new Map<string, Promise<void>>();

export class NativeModelPersistor {
  constructor(
    private readonly plugin: LlamaCppPluginShape | null = getLlamaCppBridge(),
    private readonly chunkBytes: number = NATIVE_PERSIST_CHUNK_BYTES,
  ) {}

  persistModel(args: NativePersistArgs): Promise<void> {
    const prev = persistChains.get(args.packId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.doPersist(args));
    persistChains.set(args.packId, run);
    return run.finally(() => {
      if (persistChains.get(args.packId) === run) persistChains.delete(args.packId);
    });
  }

  private async doPersist({ packId, sha256, source, onProgress }: NativePersistArgs): Promise<void> {
    if (!this.plugin) {
      throw new AppError(ErrorCode.FeatureUnsupported, 'native llama.cpp plugin unavailable', true);
    }
    // Idempotent (AC-NLM-4): a subsequent session re-persists ONLY when the
    // native file is missing or its checksum mismatches.
    const status = await this.plugin.nativeModelStatus({ packId, sha256 });
    if (status.persisted && status.sha256Matches !== false) {
      diagLog(`native persist: ${packId} already persisted — skipping handoff`);
      return;
    }
    const total = source instanceof Blob ? source.size : source.byteLength;
    // Temp-file + rename publication (AC-NLM-5): the final path appears only
    // after the full verified write; an interrupted run leaves a temp file
    // that is NEVER loadable and is truncated by the next persistBegin.
    await this.plugin.persistBegin({ packId, sha256, totalBytes: total });
    const chunks = Math.max(1, Math.ceil(total / this.chunkBytes));
    for (let i = 0; i < chunks; i++) {
      const start = i * this.chunkBytes;
      const end = Math.min(start + this.chunkBytes, total);
      const base64 = source instanceof Blob ? await blobChunkToBase64(source, start, end) : bytesToBase64(source.subarray(start, end));
      await this.plugin.persistChunk({ packId, index: i, base64 });
      onProgress?.((i + 1) / chunks);
    }
    const commit = await this.plugin.persistCommit({ packId, sha256 });
    if (!commit.persisted) {
      // Native commit rejects on a checksum mismatch — belt and braces here.
      throw new AppError(ErrorCode.ChecksumMismatch, `Native persist checksum mismatch for ${packId}`, true);
    }
    diagLog(`native persist: ${packId} persisted (${total} bytes)`);
  }
}

/** True when the pack id exists as a verified native sandbox file. */
export async function isNativeModelPersisted(
  packId: string,
  sha256?: string,
  opts?: { plugin?: LlamaCppPluginShape | null },
): Promise<boolean> {
  try {
    const bridge = opts?.plugin !== undefined ? opts.plugin : getLlamaCppBridge();
    if (!bridge) return false;
    const status = await bridge.nativeModelStatus({ packId, sha256 });
    return status.persisted && status.sha256Matches !== false;
  } catch {
    return false;
  }
}

/**
 * Path reference for a natively persisted GGUF (AC-NLM-2) — undefined when
 * the native file is missing or fails its checksum (AC-NLM-5).
 */
export async function getNativeModelHandle(
  packId: string,
  sha256: string,
  opts?: { plugin?: LlamaCppPluginShape | null },
): Promise<LlmModelHandle | undefined> {
  if (!sha256) return undefined;
  if (!(await isNativeModelPersisted(packId, sha256, opts))) return undefined;
  return { packId, sha256 };
}

/**
 * Native file lifecycle parity (AC-NLM-8): delete the native sandbox file for
 * a pack id (clearAll / corrupt eviction). Never throws — cleanup failures
 * must not break the session.
 */
export async function deleteNativeModel(packId: string): Promise<void> {
  try {
    const bridge = getLlamaCppBridge();
    if (!bridge) return;
    await bridge.deleteModel({ packId });
    diagLog(`native persist: deleted native file for ${packId}`);
  } catch (err) {
    diagLog(`native persist: delete failed for ${packId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Native LLM tier dependency (AC-NLM-9): the plugin is probed AND the model
 * is available — either already persisted natively (offline cold start) or
 * still present as the verified web cache copy (first load persists it).
 */
export async function nativeLlmPackAvailable(store: ModelStore, packId: string = requiredLlmMtPackId()): Promise<boolean> {
  if (!(await nativeLlamaSupported())) return false;
  const meta = await store.getMeta(packId);
  if (!meta) return false;
  if (await isNativeModelPersisted(packId, meta.sha256)) return true;
  try {
    return (await store.load(packId)) !== undefined;
  } catch {
    return false; // corrupt web copy — not available (never a crash)
  }
}

/**
 * The ADD-ON after the verified #46 install (AC-NLM-4): hand the verified
 * bytes to the plugin exactly once, then delete the web GGUF bytes (OQ-2),
 * keeping the meta entry. Best-effort: on any failure the web copy stays and
 * the session falls back to the wllama path (never blocks the download).
 *
 * Device-QA defect #3 guard (issue #49): ONLY the LLM pack may ever cross
 * into the native persist — this hook is wired as a generic afterPackInstall
 * (planner.ts fires it for EVERY gate-installed pack), and the ASR/MT/TTS
 * engines consume their packs from the WEB cache only. Persisting a non-LLM
 * pack natively AND deleting its web bytes kills that engine entirely
 * ("Real ASR unavailable" + the native LLM tier refusing for the missing
 * ASR pack). Non-LLM ids are rejected before ANY side effect.
 */
export async function persistLlmPackToNative(store: ModelStore, packId: string = requiredLlmMtPackId()): Promise<boolean> {
  try {
    if (packId !== requiredLlmMtPackId()) {
      diagLog(`native persist: ${packId} is not the LLM pack — skipped (web-cache-only pack)`);
      return false;
    }
    if (!(await nativeLlamaSupported())) return false;
    const meta = await store.getMeta(packId);
    if (!meta) return false;
    if (await isNativeModelPersisted(packId, meta.sha256)) {
      await deleteWebBytesBestEffort(store, packId); // already persisted — web bytes redundant
      return true;
    }
    const bytes = await store.load(packId); // checksum-verified read (#46 pipeline unchanged)
    if (!bytes) return false;
    await new NativeModelPersistor().persistModel({ packId, sha256: meta.sha256, source: bytes });
    await deleteWebBytesBestEffort(store, packId); // OQ-2: web GGUF bytes deleted after VERIFIED persist
    return true;
  } catch (err) {
    diagLog(`native persist: handoff failed (web copy kept, wllama fallback): ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * OQ-2 delete, isolated: a failed web-bytes deletion must NOT fail the
 * handoff — the expensive verified native persist already SUCCEEDED and the
 * native tier is live; the redundant web copy is only reclaimed storage.
 * Logged distinctly so a device diag session can pinpoint a stuck web copy
 * (device-QA defect #3 follow-up: the 1.7B web copy survived the first
 * on-device handoff — either this delete failed (then caught here, handoff
 * previously reported as failed) or the storage reading was stale; both are
 * now observable and non-fatal, and the next gate drops a redundant copy —
 * see planModelsForPair).
 */
async function deleteWebBytesBestEffort(store: ModelStore, packId: string): Promise<void> {
  try {
    await store.deletePackBytes(packId);
  } catch (err) {
    diagLog(`native persist: OQ-2 web-bytes delete failed for ${packId} — web copy retained: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * clearAll with native parity (AC-NLM-8): clears the web model cache AND
 * deletes every native sandbox file so no orphaned ~460 MB file survives.
 */
export async function clearAllWithNative(store: ModelStore): Promise<void> {
  const metas = await store.listInstalled();
  await store.clearAll(); // web model keys only — transcripts untouched (unchanged)
  for (const meta of metas) {
    await deleteNativeModel(meta.id);
  }
}
