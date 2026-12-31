/**
 * Resumable model downloader with progress (AC-9).
 * Downloads from GitHub Releases, reports progress, resumes via HTTP Range
 * from a previous partial buffer, and verifies the SHA-256 checksum before
 * the bytes are handed to the installer.
 */
import { diagLog } from '../shared/diag';
import { AppError, ErrorCode } from '../shared/errors';
import { sha256Hex } from './checksum';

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

export class Downloader {
  private lastQuarter = 0; // [diag] per-download milestone tracker
  async download(url: string, opts: DownloadOptions): Promise<Uint8Array> {
    this.lastQuarter = 0; // [diag] per-download milestone tracker
    const fetchFn = opts.fetchFn ?? fetch;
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

    const chunks: Uint8Array[] = [resumed];
    let received = resumed.byteLength;
    opts.onProgress?.({ receivedBytes: received, totalBytes: opts.totalBytes, fraction: opts.totalBytes > 0 ? received / opts.totalBytes : 0 });

    const body = res.body;
    if (!body) throw new AppError(ErrorCode.DownloadFailed, 'Empty response body', true);
    const stream = opts.decoder ? opts.decoder(body) : this.iterate(body);

    try {
      for await (const chunk of stream) {
        chunks.push(chunk);
        received += chunk.byteLength;
        opts.onProgress?.({
          receivedBytes: received,
          totalBytes: opts.totalBytes,
          fraction: opts.totalBytes > 0 ? received / opts.totalBytes : 0,
        });
        // [diag] milestone log every 25% (issue #46 investigation)
        const quarter = Math.floor((received / Math.max(1, opts.totalBytes)) * 4);
        if (quarter > (this.lastQuarter ?? 0)) {
          this.lastQuarter = quarter;
          // [diag] on-screen milestone (issue #46 investigation)
          diagLog(`download ${(received / 1048576).toFixed(0)} MB / ${(opts.totalBytes / 1048576).toFixed(0)} MB`);
          console.debug(`[model-gate] download progress: ${received} / ${opts.totalBytes} bytes`);
        }
      }
    } catch (err) {
      throw new AppError(ErrorCode.NetworkOffline, 'Connection lost during download', true, err);
    }

    const data = concat(chunks);
    const actual = await sha256Hex(data);
    if (actual.toLowerCase() !== opts.expectedSha256.toLowerCase()) {
      throw new AppError(
        ErrorCode.ChecksumMismatch,
        `Checksum mismatch for ${url}: expected ${opts.expectedSha256}, got ${actual}`,
        true,
      );
    }
    return data;
  }

  private async *iterate(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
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
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
