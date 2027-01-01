/**
 * Atomic, checksum-verified model installation (AC-9).
 *
 * Two-phase write: bytes land under "<id>.partial" first and only then are
 * published under the final key. A crash, network loss or corrupted download
 * can therefore never leave a half-installed pack under the final key.
 *
 * Issue #46 (AC-DL-L3): the publish phase no longer re-reads + re-hashes the
 * full buffer when the caller supplies a `verifiedSha256` — a digest the
 * STREAMING downloader already computed over exactly these bytes and verified
 * against the expected checksum (issue #46: re-reading + re-hashing ~1.3 GB
 * from the cache doubled the heap peak). The pre-publish verification invariant
 * is preserved: the streamed bytes were checksum-verified before install() was
 * ever called, and ModelStore.load() re-verifies every read and evicts corrupt
 * entries, so any post-download corruption is still caught. Callers that do
 * NOT supply a verified digest keep the original read-back-and-verify path
 * byte-for-byte.
 */
import { AppError, ErrorCode } from '../shared/errors';
import { verifyChecksum } from './checksum';
import type { PackMeta } from '../shared/types';

/** Minimal cache interface — the browser uses the Cache API; tests use a fake. */
export interface PackCache {
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | undefined>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<string[]>;
  /**
   * Issue #46 device QA: file-backed read for huge packs. A File backed by
   * OPFS storage lets consumers (the wllama model loader) read lazily WITHOUT
   * holding the whole 462 MB in the JS heap — the WebView jetsam-killed the
   * memory-backed path. Optional: caches without OPFS fall back to get().
   */
  getFile?(key: string): Promise<File | undefined>;
}

export interface InstallResult {
  meta: PackMeta;
}

export interface InstallOptions {
  /**
   * Digest of `data` already computed AND verified against expectedSha256 by
   * the streaming downloader (Downloader.downloadWithDigest). When it matches,
   * the publish phase skips the full read-back + re-hash cycle (AC-DL-L3).
   */
  verifiedSha256?: string;
}

/**
 * MODULE-LEVEL per-id install chains (defensive second layer, issue #9 QA):
 * serializes concurrent installs of the same pack id across ALL installer
 * instances, so two racing installs can never interleave writes to the same
 * partial:/pack: keys. ModelStore.install() already single-flights downloads;
 * this keeps the publish phase safe even if a caller bypasses it.
 */
const installChains = new Map<string, Promise<InstallResult>>();

export class AtomicInstaller {
  constructor(
    private readonly cache: PackCache,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async install(
    packId: string,
    data: Uint8Array,
    expectedSha256: string,
    opts: InstallOptions = {},
  ): Promise<InstallResult> {
    const prev = installChains.get(packId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.doInstall(packId, data, expectedSha256, opts));
    installChains.set(packId, run);
    try {
      return await run;
    } finally {
      if (installChains.get(packId) === run) installChains.delete(packId);
    }
  }

  private async doInstall(
    packId: string,
    data: Uint8Array,
    expectedSha256: string,
    opts: InstallOptions,
  ): Promise<InstallResult> {
    const finalKey = `pack:${packId}`;
    const partialKey = `partial:${packId}`;

    // Phase 1: write to the partial slot only (atomicity: a crash before the
    // publish phase can never leave a corrupt pack under the final key).
    try {
      console.error(`[diag] publishing: writing ${data.byteLength} bytes to partial slot…`);
      await this.cache.put(partialKey, data);
      console.error('[diag] publish: partial write OK');
    } catch (err) {
      if (err instanceof Error && err.name === 'QuotaExceededError') {
        throw new AppError(ErrorCode.StorageQuotaExceeded, 'Storage quota exceeded during install', true, err);
      }
      console.error('[diag] publish FAILED in phase 1:', err);
      throw new AppError(ErrorCode.DownloadFailed, `Failed to write model to cache: ${err instanceof Error ? err.message : String(err)}`, true, err);
    }

    // Phase 2: pre-publish checksum verification (AC-DL-L3).
    // Fast path: the streaming downloader verified these exact bytes against
    // expectedSha256 while streaming (issue #46) — no read-back + re-hash.
    const verified = opts.verifiedSha256?.toLowerCase() === expectedSha256.toLowerCase();
    let publishData = data;
    let publishBytes = data.byteLength;
    if (!verified) {
      // Legacy path (unchanged): verify the bytes we actually persisted.
      const persisted = await this.cache.get(partialKey);
      if (!persisted || !(await verifyChecksum(persisted, expectedSha256))) {
        await this.cache.delete(partialKey);
        throw new AppError(ErrorCode.ChecksumMismatch, `Checksum verification failed for ${packId}`, true);
      }
      publishData = persisted;
      publishBytes = persisted.byteLength;
    }

    // Phase 3: publish atomically (the SAME in-memory buffer — no second JS
    // copy), then clean up the partial slot.
    try {
      await this.cache.put(finalKey, publishData);
    } catch (err) {
      await this.cache.delete(partialKey);
      if (err instanceof Error && err.name === 'QuotaExceededError') {
        throw new AppError(ErrorCode.StorageQuotaExceeded, 'Storage quota exceeded during install', true, err);
      }
      throw new AppError(ErrorCode.DownloadFailed, 'Failed to publish model to cache', true, err);
    }
    await this.cache.delete(partialKey);

    return {
      meta: { id: packId, sha256: expectedSha256, bytes: publishBytes, installedAt: this.now() },
    };
  }

  /** Abortable install of a partially downloaded pack (resume support). */
  async cleanupAborted(packId: string): Promise<void> {
    await this.cache.delete(`partial:${packId}`);
  }
}
