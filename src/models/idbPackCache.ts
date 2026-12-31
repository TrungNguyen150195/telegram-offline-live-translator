/**
 * IndexedDB-backed PackCache (issue #46 device QA).
 *
 * The Cache API implementation fails on WKWebView for large single entries,
 * and single giant IDB values hit the same wall ("database connection is
 * closing" on a ~462 MB put). This adapter therefore stores each pack as a
 * series of small chunk values (IDB_CHUNK_BYTES) plus a header record, which
 * every WebKit/SQLite build handles reliably; reassembly happens on read.
 */
import type { PackCache } from './installer';

const DB_NAME = 'model-packs-v1';
const STORE = 'packs';
const VERSION = 1;
/** 4 MiB chunks — small enough for any IDB backend, large enough to be fast. */
const CHUNK_BYTES = 4 * 1024 * 1024;
/** Packs at/above this size are stored as OPFS files (file-backed Blobs). */
const OPFS_THRESHOLD = 64 * 1024 * 1024;
const OPFS_DIR = 'packs';

/** Test/headless environments without IndexedDB: degrade to a shared map. */
const MEMORY_FALLBACK_ACTIVE = typeof indexedDB === 'undefined';
const MEMORY_FALLBACK = new Map<string, Uint8Array>();

export class IndexedDbPackCache implements PackCache {
  private dbp: Promise<IDBDatabase> | null = null;

  private db(): Promise<IDBDatabase> {
    if (!this.dbp) {
      this.dbp = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, VERSION);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(STORE)) {
            req.result.createObjectStore(STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
      });
    }
    return this.dbp;
  }

  private async opfsFile(key: string, create: boolean): Promise<FileSystemFileHandle | null> {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
      return await dir.getFileHandle(`${key}.bin`, { create });
    } catch {
      return null; // OPFS unavailable -> caller falls back to chunked IDB
    }
  }

  private async opfsWrite(key: string, data: Uint8Array): Promise<boolean> {
    const handle = await this.opfsFile(key, true);
    if (!handle) return false;
    try {
      const writable = await (handle as FileSystemFileHandle & { createWritable(): Promise<FileSystemWritableFileStream> }).createWritable();
      for (let off = 0; off < data.byteLength; off += CHUNK_BYTES) {
        await writable.write(data.slice(off, Math.min(off + CHUNK_BYTES, data.byteLength)));
      }
      await writable.close();
      return true;
    } catch {
      // fall through to chunked IDB; best-effort remove the partial file
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(OPFS_DIR, { create: false });
        await dir.removeEntry(`${key}.bin`);
      } catch { /* ignore */ }
      return false;
    }
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    if (MEMORY_FALLBACK_ACTIVE) {
      MEMORY_FALLBACK.set(key, data);
      return;
    }
    if (data.byteLength >= OPFS_THRESHOLD && (await this.opfsWrite(key, data))) {
      const db = await this.db();
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ opfs: true, bytes: data.byteLength }, `${key}#meta`);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB meta write failed'));
      });
      return;
    }
    const chunks = Math.max(1, Math.ceil(data.byteLength / CHUNK_BYTES));
    for (let i = 0; i < chunks; i++) {
      const slice = data.slice(i * CHUNK_BYTES, Math.min((i + 1) * CHUNK_BYTES, data.byteLength));
      const db = await this.db();
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(slice, `${key}#chunk${i}`);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB chunk write failed'));
      });
    }
    const db = await this.db();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({ chunks, bytes: data.byteLength }, `${key}#meta`);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB meta write failed'));
    });
  }

  async getFile(key: string): Promise<File | undefined> {
    if (MEMORY_FALLBACK_ACTIVE) return undefined;
    const db = await this.db();
    const metaReq = db.transaction(STORE, 'readonly').objectStore(STORE).get(`${key}#meta`);
    const meta = await new Promise<{ opfs?: boolean; chunks: number; bytes: number } | undefined>((resolve) => {
      metaReq.onsuccess = () => resolve(metaReq.result ?? undefined);
      metaReq.onerror = () => resolve(undefined);
    });
    if (!meta?.opfs) return undefined;
    const handle = await this.opfsFile(key, false);
    if (!handle) return undefined;
    try {
      return await handle.getFile();
    } catch {
      return undefined;
    }
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    if (MEMORY_FALLBACK_ACTIVE) return MEMORY_FALLBACK.get(key);
    const db = await this.db();
    const metaReq = db.transaction(STORE, 'readonly').objectStore(STORE).get(`${key}#meta`);
    const meta = await new Promise<{ opfs?: boolean; chunks: number; bytes: number } | undefined>((resolve) => {
      metaReq.onsuccess = () => resolve(metaReq.result ?? undefined);
      metaReq.onerror = () => resolve(undefined);
    });
    if (!meta) return undefined;
    if (meta.opfs) {
      const file = await this.getFile(key);
      if (!file) return undefined;
      return new Uint8Array(await file.arrayBuffer());
    }
    const out = new Uint8Array(meta.bytes);
    for (let i = 0; i < meta.chunks; i++) {
      const chunk = await new Promise<ArrayBuffer | undefined>((resolve) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(`${key}#chunk${i}`);
        req.onsuccess = () => resolve(req.result ?? undefined);
        req.onerror = () => resolve(undefined);
      });
      if (!chunk) return undefined; // treat as missing/corrupt -> caller evicts
      out.set(new Uint8Array(chunk), i * CHUNK_BYTES);
    }
    return out;
  }

  async delete(key: string): Promise<boolean> {
    if (MEMORY_FALLBACK_ACTIVE) return MEMORY_FALLBACK.delete(key);
    const db = await this.db();
    const keys: string[] = [];
    {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys();
      const all = await new Promise<IDBValidKey[]>((resolve) => {
        req.onsuccess = () => resolve((req.result ?? []) as IDBValidKey[]);
        req.onerror = () => resolve([]);
      });
      const prefix = `${key}#`;
      for (const k of all) if (typeof k === 'string' && k.startsWith(prefix)) keys.push(k);
    }
    if (keys.length === 0) return false;
    // remove any OPFS-backed file for this pack (best-effort)
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(OPFS_DIR, { create: false });
      await dir.removeEntry(`${key}.bin`);
    } catch { /* not OPFS-backed or already gone */ }
    const tx = db.transaction(STORE, 'readwrite');
    for (const k of keys) tx.objectStore(STORE).delete(k);
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => resolve(); // best-effort cleanup
    });
    return true;
  }

  async keys(): Promise<string[]> {
    if (MEMORY_FALLBACK_ACTIVE) return [...MEMORY_FALLBACK.keys()];
    const db = await this.db();
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys();
    const all = await new Promise<IDBValidKey[]>((resolve) => {
      req.onsuccess = () => resolve((req.result ?? []) as IDBValidKey[]);
      req.onerror = () => resolve([]);
    });
    // logical keys: chunk records carry a #chunk suffix; meta records are the
    // authoritative presence marker.
    const logical = new Set<string>();
    for (const k of all) {
      const s = typeof k === 'string' ? k : '';
      if (s.endsWith('#meta')) logical.add(s.slice(0, -'#meta'.length));
    }
    return [...logical];
  }
}
