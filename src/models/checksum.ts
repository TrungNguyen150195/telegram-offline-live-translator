/**
 * SHA-256 checksum helpers (AC-9).
 *
 * Issue #46 (AC-DL-L2/L4): hashing is done with the pure-JS incremental
 * implementation over BOUNDED SLICES of the input (views — no copies).
 * `crypto.subtle.digest` on a full ~1.3 GB buffer makes WebKit hold an extra
 * full copy (~1.45 GB peak) and jetsamed WKWebView; the sliced incremental
 * form keeps the peak at one buffer. The async signatures are kept so every
 * call site (Downloader, AtomicInstaller, ModelStore.load) is memory-bounded
 * without API churn.
 */
import { IncrementalSha256 } from './sha256';

/** Slice size for hashing in-memory buffers (subarray views, no copies). */
export const SHA256_SLICE_BYTES = 4 * 1024 * 1024;

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const hash = new IncrementalSha256();
  for (let offset = 0; offset < data.byteLength; offset += SHA256_SLICE_BYTES) {
    hash.update(data.subarray(offset, Math.min(offset + SHA256_SLICE_BYTES, data.byteLength)));
  }
  return hash.digestHex();
}

export async function verifyChecksum(data: Uint8Array, expectedSha256: string): Promise<boolean> {
  const actual = await sha256Hex(data);
  return actual.toLowerCase() === expectedSha256.toLowerCase();
}
