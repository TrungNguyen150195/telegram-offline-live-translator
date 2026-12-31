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
  ): Promise<InstallResult> {
    const prev = installChains.get(packId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.doInstall(packId, data, expectedSha256));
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
  ): Promise<InstallResult> {
    const finalKey = `pack:${packId}`;
    const partialKey = `partial:${packId}`;

    // Phase 1: write to the partial slot only.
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
