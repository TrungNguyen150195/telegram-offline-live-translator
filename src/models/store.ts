/**
 * ModelStore: model pack lifecycle over a PackCache (AC-9, AC-10, AC-15).
 *
 * - install(): download (progress) -> atomic install -> metadata entry.
 * - load(): returns cached pack bytes, re-verifying the checksum on every
 *   load (non-regression invariant); corrupted entries are removed.
 * - listInstalled()/totalBytes(): storage indicator.
 * - clearAll(): deletes ONLY model keys — user transcripts live in a
 *   separate namespace and are never touched.
 */
import type { ModelPackDescriptor, PackMeta } from '../shared/types';
import { diagLog } from '../shared/diag';
import { AppError, ErrorCode } from '../shared/errors';
import { verifyChecksum } from './checksum';
import { Downloader, type DownloadProgress } from './downloader';
import { AtomicInstaller, type PackCache } from './installer';

const META_PREFIX = 'meta:';
const PACK_PREFIX = 'pack:';

/**
 * MODULE-LEVEL single-flight registry (concurrent-install fix, issue #9 QA):
 * every call site creates its own ModelStore instance, so a per-instance
 * map would never dedupe. Keyed by pack id; concurrent install() calls for
 * the same id join the in-flight download+install instead of racing a
 * second one (two concurrent AtomicInstaller runs for one id interleave
 * writes to the same partial:/pack:/meta: keys -> checksum mismatch).
 * The entry is removed when the promise settles, so failures are retryable.
 */
const inFlightInstalls = new Map<string, Promise<PackMeta>>();

export class ModelStore {
  constructor(
    private readonly cache: PackCache,
    private readonly downloader: Downloader = new Downloader(),
    private readonly installer: AtomicInstaller | null = null,
  ) {}

  private get installer_(): AtomicInstaller {
    return this.installer ?? new AtomicInstaller(this.cache);
  }

  /**
   * Download + atomic install a pack. Progress reports 0..1 (AC-9).
   * Concurrent calls (across ALL ModelStore instances) for the same pack id
   * join the in-flight install and share its result — only one download
   * happens. Joiners do not receive progress callbacks (the download is
   * already owned by the first caller).
   */
  async install(
    pack: ModelPackDescriptor,
    onProgress?: (p: DownloadProgress) => void,
  ): Promise<PackMeta> {
    const existing = inFlightInstalls.get(pack.id);
    if (existing) return existing;
    const promise = this.doInstall(pack, onProgress).finally(() => {
      if (inFlightInstalls.get(pack.id) === promise) inFlightInstalls.delete(pack.id);
    });
    inFlightInstalls.set(pack.id, promise);
    return promise;
  }

  private async doInstall(
    pack: ModelPackDescriptor,
    onProgress?: (p: DownloadProgress) => void,
  ): Promise<PackMeta> {
    try {
      // [diag] report storage pressure + install stage (issue #46)
      if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        console.error(`[diag] storage: usage=${est.usage} quota=${est.quota}`);
      }
      console.error(`[diag] installing pack ${pack.id} (${pack.bytes} bytes)`);
      diagLog(`downloaded OK, publishing ${pack.id}…`);
      const data = await this.downloader.download(pack.url, {
        expectedSha256: pack.sha256,
        totalBytes: pack.bytes,
        onProgress,
      });
      const { meta } = await this.installer_.install(pack.id, data, pack.sha256);
      await this.cache.put(
        `${META_PREFIX}${pack.id}`,
        new TextEncoder().encode(JSON.stringify(meta)),
      );
      return meta;
    } catch (err) {
      // [diag] surface install failures in the device console (issue #46)
      console.error('[diag] install FAILED:', err instanceof Error ? `${err.name}: ${err.message} | stack: ${err.stack?.slice(0, 400)}` : String(err));
      diagLog(`install FAILED: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      await this.installer_.cleanupAborted(pack.id);
      throw err;
    }
  }

  /** Load an installed pack, re-verifying its checksum (corrupt -> removed). */
  async load(packId: string): Promise<Uint8Array | undefined> {
    const data = await this.cache.get(`${PACK_PREFIX}${packId}`);
    if (!data) return undefined;
    const meta = await this.getMeta(packId);
    if (meta && !(await verifyChecksum(data, meta.sha256))) {
      await this.cache.delete(`${PACK_PREFIX}${packId}`);
      await this.cache.delete(`${META_PREFIX}${packId}`);
      throw new AppError(ErrorCode.ChecksumMismatch, `Cached pack ${packId} is corrupt; reinstall required`, true);
    }
    return data;
  }

  /**
   * Issue #46 device QA: file-backed load for huge packs. Returns an OPFS
   * File (lazily paged-in by consumers) instead of a 462 MB in-heap buffer.
   * The checksum is still verified before the file is handed out (corrupt ->
   * evicted, same contract as load()).
   */
  async loadFile(packId: string): Promise<File | undefined> {
    if (!this.cache.getFile) {
      const data = await this.load(packId);
      return data ? new File([data.slice().buffer as ArrayBuffer], `${packId}.bin`) : undefined;
    }
    const file = await this.cache.getFile(`${PACK_PREFIX}${packId}`);
    if (!file) return undefined;
    const meta = await this.getMeta(packId);
    const buf = new Uint8Array(await file.arrayBuffer()); // transient, freed after verify
    if (!meta || !(await verifyChecksum(buf, meta.sha256))) {
      await this.cache.delete(`${PACK_PREFIX}${packId}`);
      await this.cache.delete(`${META_PREFIX}${packId}`);
      throw new AppError(ErrorCode.ChecksumMismatch, `Cached pack ${packId} is corrupt; reinstall required`, true);
    }
    return file;
  }

  async getMeta(packId: string): Promise<PackMeta | undefined> {
    const raw = await this.cache.get(`${META_PREFIX}${packId}`);
    if (!raw) return undefined;
    return JSON.parse(new TextDecoder().decode(raw)) as PackMeta;
  }

  /** Storage indicator (AC-10): installed packs + total bytes. */
  async listInstalled(): Promise<PackMeta[]> {
    const metas: PackMeta[] = [];
    for (const key of await this.cache.keys()) {
      if (key.startsWith(META_PREFIX)) {
        const meta = await this.getMeta(key.slice(META_PREFIX.length));
        if (meta) metas.push(meta);
      }
    }
    return metas.sort((a, b) => a.id.localeCompare(b.id));
  }

  async totalBytes(): Promise<number> {
    const metas = await this.listInstalled();
    return metas.reduce((n, m) => n + m.bytes, 0);
  }

  /**
   * Clear cached models (AC-10). Only keys with the model/meta prefixes are
   * deleted; transcripts (stored outside the model cache) are untouched.
   */
  async clearAll(): Promise<void> {
    const keys = await this.cache.keys();
    for (const key of keys) {
      if (key.startsWith(PACK_PREFIX) || key.startsWith(META_PREFIX) || key.startsWith('partial:')) {
        await this.cache.delete(key);
      }
    }
  }

  /** True when every pack required for the pair is installed (AC-14 gate). */
  async isPairReady(
    pack: ModelPackDescriptor,
    requiredIds: string[],
  ): Promise<boolean> {
    void pack;
    for (const id of requiredIds) {
      if (!(await this.cache.get(`${PACK_PREFIX}${id}`))) return false;
    }
    return true;
  }
}
