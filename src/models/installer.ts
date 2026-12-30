/**
 * Atomic, checksum-verified model installation (AC-9).
 *
 * Two-phase write: bytes land under "<id>.partial" first, are re-verified
 * against the expected checksum, and only then are published under the final
 * key. A crash, network loss or corrupted download can therefore never leave
 * a half-installed pack under the final key.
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
}

export interface InstallResult {
  meta: PackMeta;
}

export class AtomicInstaller {
  constructor(
    private readonly cache: PackCache,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async install(
    packId: string,
    data: Uint8Array,
    expectedSha256: string,
  ): Promise<InstallResult> {
    const finalKey = `pack:${packId}`;
    const partialKey = `partial:${packId}`;

    // Phase 1: write to the partial slot only.
    try {
      await this.cache.put(partialKey, data);
    } catch (err) {
      if (err instanceof Error && err.name === 'QuotaExceededError') {
        throw new AppError(ErrorCode.StorageQuotaExceeded, 'Storage quota exceeded during install', true, err);
      }
      throw new AppError(ErrorCode.DownloadFailed, 'Failed to write model to cache', true, err);
    }

    // Phase 2: verify the bytes we actually persisted.
    const persisted = await this.cache.get(partialKey);
    if (!persisted || !(await verifyChecksum(persisted, expectedSha256))) {
      await this.cache.delete(partialKey);
      throw new AppError(ErrorCode.ChecksumMismatch, `Checksum verification failed for ${packId}`, true);
    }

    // Phase 3: publish atomically, then clean up the partial slot.
    try {
      await this.cache.put(finalKey, persisted);
    } catch (err) {
      await this.cache.delete(partialKey);
      if (err instanceof Error && err.name === 'QuotaExceededError') {
        throw new AppError(ErrorCode.StorageQuotaExceeded, 'Storage quota exceeded during install', true, err);
      }
      throw new AppError(ErrorCode.DownloadFailed, 'Failed to publish model to cache', true, err);
    }
    await this.cache.delete(partialKey);

    return {
      meta: { id: packId, sha256: expectedSha256, bytes: persisted.byteLength, installedAt: this.now() },
    };
  }

  /** Abortable install of a partially downloaded pack (resume support). */
  async cleanupAborted(packId: string): Promise<void> {
    await this.cache.delete(`partial:${packId}`);
  }
}
