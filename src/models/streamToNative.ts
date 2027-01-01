/**
 * Issue #65 — fused STREAMING download straight into the native persist.
 *
 * Device-verified defect: the #46 buffer path holds ONE full-size
 * Uint8Array(totalBytes) in the WKWebView JS heap (AC-DL-L2 fixed the hash
 * blowup but the single preallocation stayed). The 1.7B pack (~1.28 GB)
 * survived it; the 2.3 GB 4B pack is jetsam-killed at ~80% ("hang and auto
 * reset") — the download dies, the partial bytes are lost and the user is
 * one fixed build away from testing 4B.
 *
 * Fix: for packs at/above STREAM_TO_NATIVE_THRESHOLD_BYTES, stream the fetch
 * body chunk-by-chunk DIRECTLY into the native plugin's persistChunk bridge
 * (the exact 1 MiB base64 chunked handoff OQ-3 chose, device-proven in #49)
 * while the SHA-256 is computed incrementally over the same chunks. NO
 * full-size JS buffer ever exists: the only long-lived JS state is one
 * NATIVE_PERSIST_CHUNK_BYTES re-chunk accumulator plus the in-flight network
 * chunk — a few MB regardless of pack size.
 *
 * Ordering/integrity semantics (AC-DL-L3 parity):
 * - persistChunk calls are strictly sequential (index 0..N-1, each <= 1 MiB),
 *   the same file layout NativeModelPersistor produces, so the native side
 *   sees one identical write pattern.
 * - The incremental digest is verified against the manifest pin BEFORE
 *   persistCommit — a bad temp file is never published.
 * - persistBegin TRUNCATES any leftover native temp from a previous failed
 *   attempt, so this path restarts from 0. HTTP Range resume (a buffer-path
 *   feature) is intentionally NOT built for native temp files in this PR —
 *   the temp file is never loadable and a failed 2.3 GB attempt re-downloads.
 *   Documented trade-off; revisit only if device evidence demands it.
 * - The web cache receives ONLY the meta entry (sha256/bytes) — the pack
 *   bytes NEVER enter the WebView (no idbPackCache pack: copy), mirroring the
 *   #49 1.7B adopt flow whose post-persist state is already native-only
 *   (nativeModelStatus gate + meta = "available").
 */
import { AppError, ErrorCode } from '../shared/errors';
import { IncrementalSha256 } from './sha256';
import { iterateResponseBody, type DownloadProgress } from './downloader';
import { NATIVE_PERSIST_CHUNK_BYTES, bytesToBase64 } from './nativePersist';
import { getLlamaCppBridge, nativeLlamaSupported, type LlamaCppPluginShape } from '../mt/llm/nativeLlama';
import type { ModelPackDescriptor, PackMeta } from '../shared/types';

/**
 * Packs at/above this advertised size must NOT pass through a JS buffer —
 * they stream directly into the native persist (issue #65). Smaller packs
 * keep the #46 buffer path unchanged (resume semantics included).
 */
export const STREAM_TO_NATIVE_THRESHOLD_BYTES = 500 * 1024 * 1024;

export interface StreamToNativeArgs {
  url: string;
  packId: string;
  /** Expected SHA-256 (the manifest pin) the incremental digest must match. */
  expectedSha256: string;
  /** Advertised size (progress denominator + persistBegin size). */
  totalBytes: number;
  plugin: LlamaCppPluginShape;
  /** Native handoff chunk size; defaults to the OQ-3 choice (1 MiB). */
  chunkBytes?: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
}

export interface StreamToNativeResult {
  /** Verified SHA-256 of the complete file (== expectedSha256). */
  sha256: string;
  bytes: number;
  /** Meta entry to adopt in the web cache (meta ONLY — no pack bytes). */
  meta: PackMeta;
}

/**
 * Stream `url` into the native plugin's temp file and commit it atomically.
 * Throws before ANY commit when the body cannot be fully streamed and
 * verified; the leftover native temp is truncated by the next persistBegin.
 */
export async function downloadAndPersistToNative(args: StreamToNativeArgs): Promise<StreamToNativeResult> {
  const chunkBytes = args.chunkBytes ?? NATIVE_PERSIST_CHUNK_BYTES;
  const fetchFn = args.fetchFn ?? fetch;

  let res: Response;
  try {
    // NO Range header by design: a native temp file is never loadable and
    // persistBegin truncates it — the streaming path always starts from 0.
    res = await fetchFn(args.url, { signal: args.signal });
  } catch (err) {
    throw new AppError(ErrorCode.NetworkOffline, `Cannot reach ${args.url}`, true, err);
  }
  if (!res.ok) {
    throw new AppError(ErrorCode.DownloadFailed, `Download failed: HTTP ${res.status}`, true);
  }
  const body = res.body;
  if (!body) throw new AppError(ErrorCode.DownloadFailed, 'Empty response body', true);

  // Truncates any native temp from a previous failed attempt (restart from 0).
  await args.plugin.persistBegin({ packId: args.packId, sha256: args.expectedSha256, totalBytes: args.totalBytes });

  const hash = new IncrementalSha256();
  // The ONLY long-lived JS buffer in this path (issue #65): one persist chunk.
  const acc = new Uint8Array(chunkBytes);
  let accLen = 0;
  let chunkIndex = 0;
  let received = 0;

  const writePersistChunk = async (bytes: Uint8Array): Promise<void> => {
    try {
      await args.plugin.persistChunk({ packId: args.packId, index: chunkIndex, base64: bytesToBase64(bytes) });
    } catch (err) {
      throw new AppError(ErrorCode.DownloadFailed, `Native persistChunk failed for ${args.packId} (index ${chunkIndex})`, true, err);
    }
    chunkIndex += 1;
  };

  try {
    for await (const networkChunk of iterateResponseBody(body)) {
      hash.update(networkChunk);
      let offset = 0;
      while (offset < networkChunk.byteLength) {
        const take = Math.min(chunkBytes - accLen, networkChunk.byteLength - offset);
        acc.set(networkChunk.subarray(offset, offset + take), accLen);
        accLen += take;
        offset += take;
        if (accLen === chunkBytes) {
          await writePersistChunk(acc);
          accLen = 0;
        }
      }
      received += networkChunk.byteLength;
      args.onProgress?.({
        receivedBytes: received,
        totalBytes: args.totalBytes,
        fraction: args.totalBytes > 0 ? received / args.totalBytes : 0,
      });
    }
  } catch (err) {
    // AppError (native handoff failure) propagates honestly; body-read
    // failures map to the retryable offline error exactly like the #46 path.
    if (err instanceof AppError) throw err;
    throw new AppError(ErrorCode.NetworkOffline, 'Connection lost during download', true, err);
  }
  if (accLen > 0) await writePersistChunk(acc.subarray(0, accLen));

  // Verify the incremental digest BEFORE persistCommit — a mismatched temp
  // file is never published (AC-DL-L3 parity with the #46 path).
  const sha256 = hash.digestHex();
  if (sha256.toLowerCase() !== args.expectedSha256.toLowerCase()) {
    throw new AppError(
      ErrorCode.ChecksumMismatch,
      `Checksum mismatch for ${args.url}: expected ${args.expectedSha256}, got ${sha256}`,
      true,
    );
  }

  const commit = await args.plugin.persistCommit({ packId: args.packId, sha256 });
  if (!commit.persisted) {
    throw new AppError(ErrorCode.ChecksumMismatch, `Native persist commit failed for ${args.packId}`, true);
  }
  const meta: PackMeta = { id: args.packId, sha256, bytes: received, installedAt: Date.now() };
  return { sha256, bytes: received, meta };
}

export type StreamToNativeInstaller = (args: {
  pack: ModelPackDescriptor;
  onProgress?: (p: DownloadProgress) => void;
}) => Promise<PackMeta | null>;

/**
 * The production sink (ModelStore's default). Null => streaming is not
 * applicable (no native plugin) and the caller falls back to the #46 buffer
 * path — plain-web sessions behave exactly as before.
 */
export async function defaultStreamToNativeInstall(args: {
  pack: ModelPackDescriptor;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<PackMeta | null> {
  if (!(await nativeLlamaSupported())) return null;
  const plugin = getLlamaCppBridge();
  if (!plugin) return null;
  // Already persisted (e.g. a previous attempt committed, or a re-install
  // after the web bytes were dropped): adopt it WITHOUT re-downloading.
  const status = await plugin.nativeModelStatus({ packId: args.pack.id, sha256: args.pack.sha256 });
  if (status.persisted && status.sha256Matches !== false) {
    args.onProgress?.({ receivedBytes: args.pack.bytes, totalBytes: args.pack.bytes, fraction: 1 });
    return { id: args.pack.id, sha256: args.pack.sha256, bytes: status.bytes ?? args.pack.bytes, installedAt: Date.now() };
  }
  const result = await downloadAndPersistToNative({
    url: args.pack.url,
    packId: args.pack.id,
    expectedSha256: args.pack.sha256,
    totalBytes: args.pack.bytes,
    plugin,
    onProgress: args.onProgress,
  });
  return result.meta;
}
