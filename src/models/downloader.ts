/**
 * Resumable, STREAMING model downloader with progress (AC-9).
 *
 * Issue #46 (AC-DL-L2): the body is streamed into ONE preallocated
 * Uint8Array(totalBytes) written chunk-by-chunk, and the SHA-256 is computed
 * INCREMENTALLY over the stream chunks while they arrive. The previous
 * accumulate-all-chunks -> concat -> full-buffer crypto.subtle pipeline
 * tripled the peak heap (~1.45 GB for the ~1.3 GB LLM pack) and jetsamed
 * WKWebView right at the end of the download. The peak is now exactly one
 * totalBytes buffer; the pathological cases (unknown/lying totalBytes) grow
 * the buffer geometrically instead of accumulating a chunks array.
 *
 * Resume semantics are unchanged (AC-9): a partial prefix is resumed via
 * HTTP Range (server 206) and folded into the SAME incremental hash, so the
 * digest still covers the complete file. The checksum is verified BEFORE any
 * byte is handed to the installer (AC-9/AC-DL-L3).
 */
import { AppError, ErrorCode } from '../shared/errors';
import { IncrementalSha256 } from './sha256';

export interface DownloadProgress {
  receivedBytes: number;
  totalBytes: number;
  fraction: number;
}

export interface DownloadOptions {
  expectedSha256: string;
  totalBytes: number;
  onProgress?: (progress: DownloadProgress) => void;
  /** Previously downloaded prefix bytes to resume from (optional). */
  resumeFrom?: Uint8Array;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  decoder?: (body: ReadableStream<Uint8Array>) => AsyncIterable<Uint8Array>;
}

export interface DownloadResult {
  data: Uint8Array;
  /** Verified SHA-256 of the COMPLETE file (== expectedSha256). */
  sha256: string;
}

/** Fallback capacity when the manifest advertises no size (grown on demand). */
const UNKNOWN_SIZE_INITIAL_BYTES = 1024 * 1024;

export class Downloader {
  /**
   * Optional instance-level fetch (tests / embedders). Per-call opts.fetchFn
   * still wins; the global fetch remains the production default.
   */
  constructor(private readonly defaultFetchFn?: typeof fetch) {}

  async download(url: string, opts: DownloadOptions): Promise<Uint8Array> {
    return (await this.downloadWithDigest(url, opts)).data;
  }

  /**
   * Streaming download that also returns the verified digest, so the caller
   * (ModelStore) can hand it to the atomic installer and the publish phase
   * needs NO second full-buffer hash cycle (AC-DL-L3, issue #46).
   */
  async downloadWithDigest(url: string, opts: DownloadOptions): Promise<DownloadResult> {
    const fetchFn = opts.fetchFn ?? this.defaultFetchFn ?? fetch;
    const headers: Record<string, string> = {};
    if (opts.resumeFrom && opts.resumeFrom.byteLength > 0) {
      headers.Range = `bytes=${opts.resumeFrom.byteLength}-`;
    }

    let res: Response;
    try {
      res = await fetchFn(url, { headers, signal: opts.signal });
    } catch (err) {
      throw new AppError(ErrorCode.NetworkOffline, `Cannot reach ${url}`, true, err);
    }

    if (!res.ok && res.status !== 206) {
      throw new AppError(ErrorCode.DownloadFailed, `Download failed: HTTP ${res.status}`, true);
    }

    const resumed =
      opts.resumeFrom && opts.resumeFrom.byteLength > 0 && res.status === 206
        ? opts.resumeFrom
        : new Uint8Array(0);

    let received = resumed.byteLength;
    // ONE preallocated buffer for the whole file (AC-DL-L2). totalBytes is the
    // FULL advertised size — under a resume it already covers the prefix.
    let buffer: Uint8Array<ArrayBuffer> = new Uint8Array(initialCapacity(received, opts.totalBytes));
    buffer.set(resumed, 0);
    const hash = new IncrementalSha256();
    hash.update(resumed);
    opts.onProgress?.({ receivedBytes: received, totalBytes: opts.totalBytes, fraction: opts.totalBytes > 0 ? received / opts.totalBytes : 0 });

    const body = res.body;
    if (!body) throw new AppError(ErrorCode.DownloadFailed, 'Empty response body', true);
    const stream = opts.decoder ? opts.decoder(body) : this.iterate(body);

    try {
      for await (const chunk of stream) {
        if (received + chunk.byteLength > buffer.byteLength) {
          // Pathological only (server overruns the advertised size, or the
          // manifest advertised 0): grow geometrically instead of accumulating.
          buffer = growBuffer(buffer, received + chunk.byteLength);
        }
        buffer.set(chunk, received);
        hash.update(chunk);
        received += chunk.byteLength;
        opts.onProgress?.({
          receivedBytes: received,
          totalBytes: opts.totalBytes,
          fraction: opts.totalBytes > 0 ? received / opts.totalBytes : 0,
        });
      }
    } catch (err) {
      throw new AppError(ErrorCode.NetworkOffline, 'Connection lost during download', true, err);
    }

    // Incremental digest over the streamed chunks — NO concat, NO full-buffer
    // crypto.subtle copy (AC-DL-L2).
    const sha256 = hash.digestHex();
    if (sha256.toLowerCase() !== opts.expectedSha256.toLowerCase()) {
      throw new AppError(
        ErrorCode.ChecksumMismatch,
        `Checksum mismatch for ${url}: expected ${opts.expectedSha256}, got ${sha256}`,
        true,
      );
    }
    return { data: received === buffer.byteLength ? buffer : buffer.subarray(0, received), sha256 };
  }

  private async *iterate(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
    yield* iterateResponseBody(body);
  }
}

/**
 * Shared response-body iteration (issue #65: also used by the streaming
 * download-to-native-persist path so both paths read the body identically —
 * one read at a time, released reader, no buffering).
 */
export async function* iterateResponseBody(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Known advertised size -> ONE exact allocation; unknown -> grown on demand. */
function initialCapacity(resumedBytes: number, totalBytes: number): number {
  if (totalBytes > 0) return Math.max(totalBytes, resumedBytes);
  return Math.max(resumedBytes, UNKNOWN_SIZE_INITIAL_BYTES);
}

function growBuffer(current: Uint8Array, needed: number): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(Math.max(current.byteLength * 2, needed));
  next.set(current, 0);
  return next;
}
