/**
 * ModelStore: model pack lifecycle over a PackCache (AC-9, AC-10, AC-15).
 *
 * - install(): STREAMING download (progress, incremental checksum, issue #46)
 *   -> atomic install (no extra full-buffer hash cycle) -> metadata entry.
 * - load(): returns cached pack bytes, re-verifying the checksum on every
 *   load (non-regression invariant); corrupted entries are removed.
 * - listInstalled()/totalBytes(): storage indicator.
 * - clearAll(): deletes ONLY model keys — user transcripts live in a
 *   separate namespace and are never touched.
 */
import type { ModelPackDescriptor, PackMeta } from '../shared/types';
import { AppError, ErrorCode } from '../shared/errors';
import { verifyChecksum } from './checksum';
import { Downloader, type DownloadProgress } from './downloader';
import { AtomicInstaller, type PackCache } from './installer';
import {
  STREAM_TO_NATIVE_THRESHOLD_BYTES,
  defaultStreamToNativeInstall,
  type StreamToNativeInstaller,
} from './streamToNative';
import { diagLog } from '../shared/diag';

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
    /**
     * Issue #65: the fused download-to-native-persist sink for BIG packs
     * (>= STREAM_TO_NATIVE_THRESHOLD_BYTES). Default: the production sink
     * (native plugin streaming; null => #46 buffer path). Tests inject a
     * spy/fake or `null` to force the buffer path.
     */
    private readonly streamToNative: StreamToNativeInstaller | null = defaultStreamToNativeInstall,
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
      // Issue #65 (jetsam fix): BIG packs NEVER pass through a JS buffer.
      // The body is streamed chunk-by-chunk straight into the native persist
      // (persistBegin/persistChunk/persistCommit) and the web cache adopts
      // ONLY the meta entry — the same native-only state the #49 1.7B flow
      // ends in (nativeModelStatus gate + meta = available, no web GGUF).
      // When the sink is not applicable (no native plugin) it returns null
      // and the #46 buffer path runs unchanged below.
      if (this.streamToNative && pack.bytes >= STREAM_TO_NATIVE_THRESHOLD_BYTES) {
        const nativeMeta = await this.streamToNative({ pack, onProgress });
        if (nativeMeta) {
          diagLog(`stream-to-native: ${pack.id} adopted natively (${nativeMeta.bytes} bytes) — meta-only web entry`);
          await this.cache.put(
            `${META_PREFIX}${pack.id}`,
            new TextEncoder().encode(JSON.stringify(nativeMeta)),
          );
          return nativeMeta;
        }
      }
      // Issue #46 (AC-DL-L2/L3): prefer the STREAMING download, which verifies
      // the checksum incrementally over the chunks and returns the verified
      // digest — the installer's publish phase then needs NO second full-buffer
      // hash cycle. Fake downloaders in tests only implement download(); they
      // transparently fall back to the legacy read-back-and-verify publish.
      const streaming = this.downloader as Downloader & { downloadWithDigest?: Downloader['downloadWithDigest'] };
      let data: Uint8Array;
      let verifiedSha256: string | undefined;
      if (typeof streaming.downloadWithDigest === 'function') {
        const result = await streaming.downloadWithDigest(pack.url, {
          expectedSha256: pack.sha256,
          totalBytes: pack.bytes,
          onProgress,
        });
        data = result.data;
        verifiedSha256 = result.sha256;
      } else {
        data = await this.downloader.download(pack.url, {
          expectedSha256: pack.sha256,
          totalBytes: pack.bytes,
          onProgress,
        });
      }
      diagLog(`downloaded OK, publishing ${pack.id}…`);
      const { meta } = await this.installer_.install(pack.id, data, pack.sha256, { verifiedSha256 });
      await this.cache.put(
        `${META_PREFIX}${pack.id}`,
        new TextEncoder().encode(JSON.stringify(meta)),
      );
      return meta;
    } catch (err) {
      await this.installer_.cleanupAborted(pack.id);
      throw err;
    }
  }

  /** Load an installed pack, re-verifying its checksum (corrupt -> removed). */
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

  async getMeta(packId: string): Promise<PackMeta | undefined> {
    const raw = await this.cache.get(`${META_PREFIX}${packId}`);
    if (!raw) return undefined;
    return JSON.parse(new TextDecoder().decode(raw)) as PackMeta;
  }

  /**
   * Issue #49 (OQ-2): delete ONLY the cached GGUF bytes and KEEP the meta
   * entry — after the verified one-time native persist the web copy is
   * redundant (the native runtime mmaps the sandbox file), but the meta's
   * sha256/bytes remain needed for integrity checks + the storage indicator.
   */
  async deletePackBytes(packId: string): Promise<void> {
    await this.cache.delete(`${PACK_PREFIX}${packId}`);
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
