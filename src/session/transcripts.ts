/**
 * Persistent user transcripts, stored in a namespace fully separate from the
 * model cache. Non-regression invariant: clearing cached models must NEVER
 * delete transcripts.
 *
 * Issue #24 (AC-5/AC-6): persistence is batched + quota-safe.
 *  - Batching: entries are appended to bounded internal "chunk" keys
 *    (`transcripts.v1.chunk.<n>`), so `save()` serializes ONE small chunk —
 *    never the full history (the old single-key save re-serialized every
 *    stored entry on each save: O(n) per save, O(n²) per session).
 *  - Quota safety: `setItem` failures never propagate raw; they surface as
 *    `AppError(StorageQuotaExceeded)` (existing error taxonomy) so the UI can
 *    show an actionable banner and the session continues unaffected.
 *  - Compatibility: the legacy single-key format (`transcripts.v1`) stays
 *    readable; it is migrated to chunks on the first save. Restore paths
 *    never delete anything from storage (AC-2).
 */
import { AppError, ErrorCode } from '../shared/errors';
import type { Caption, LangPair } from '../shared/types';

export interface StoredTranscript {
  id: string;
  pair: string;
  text: string;
  translatedText: string | null;
  savedAt: number;
}

export interface TranscriptStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const TRANSCRIPTS_KEY = 'transcripts.v1';

/** Entries per chunk key: each save serializes at most one chunk. */
export const TRANSCRIPT_CHUNK_SIZE = 50;

/** Default cap for `listRecent` (was the #24 boot-restore window; now test-only). */
export const TRANSCRIPT_RESTORE_LIMIT = 200;

const chunkKey = (index: number): string => `${TRANSCRIPTS_KEY}.chunk.${index}`;

/**
 * Test-only since #32 (clean refresh): no production consumer — boot/pipeline
 * restore was removed. Kept for the storage-only transcripts design and a
 * future history UI; do not delete in this issue.
 */
export function transcriptToCaption(entry: StoredTranscript): Caption {
  return {
    id: entry.id,
    sourceText: entry.text,
    translatedText: entry.translatedText,
    provisionalTranslation: null,
    isPartial: false,
    speakerId: null,
    pair: entry.pair as LangPair,
    generation: 0,
  };
}

function parseEntries(raw: string | null): StoredTranscript[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredTranscript[]) : null;
  } catch {
    return null; // corrupt/partial JSON degrades to "absent" (BA edge case)
  }
}

/** Map any storage failure onto the existing error taxonomy (AC-6). */
function quotaError(err: unknown): AppError {
  const name = (err as { name?: string } | null)?.name;
  const message = err instanceof Error ? err.message : String(err);
  if (name === 'QuotaExceededError' || message === 'QuotaExceededError') {
    return new AppError(ErrorCode.StorageQuotaExceeded, 'Storage quota exceeded.', true, err);
  }
  return new AppError(ErrorCode.StorageQuotaExceeded, message, true, err);
}

export class TranscriptsStore {
  /** Discovered chunk-key count; null until the first list/save touches storage. */
  private chunkCount: number | null = null;
  /** Entries currently held by the last chunk (the append target). */
  private lastChunkLength = 0;

  constructor(
    private readonly storage: TranscriptStorage = globalThis.localStorage,
  ) {}

  /**
   * Discover the chunk layout once per instance (cheap key reads, no bulk
   * serialization). The legacy single-key format stays readable until the
   * first save migrates it to chunks (list() prefers chunks afterwards).
   */
  private discover(): void {
    if (this.chunkCount !== null) return;
    let n = 0;
    while (this.storage.getItem(chunkKey(n)) !== null) n++;
    this.chunkCount = n;
    if (n > 0) {
      const last = parseEntries(this.storage.getItem(chunkKey(n - 1)));
      this.lastChunkLength = last ? last.length : TRANSCRIPT_CHUNK_SIZE;
    }
  }

  /** One-time legacy migration: full history re-chunked, legacy key dropped. */
  private migrateLegacy(): void {
    if (this.chunkCount !== 0) return;
    const legacy = parseEntries(this.storage.getItem(TRANSCRIPTS_KEY));
    if (!legacy || legacy.length === 0) return;
    for (let i = 0; i * TRANSCRIPT_CHUNK_SIZE < legacy.length; i++) {
      const chunk = legacy.slice(i * TRANSCRIPT_CHUNK_SIZE, (i + 1) * TRANSCRIPT_CHUNK_SIZE);
      try {
        this.storage.setItem(chunkKey(i), JSON.stringify(chunk));
      } catch (err) {
        throw quotaError(err);
      }
    }
    this.chunkCount = Math.ceil(legacy.length / TRANSCRIPT_CHUNK_SIZE);
    this.lastChunkLength = legacy.length - (this.chunkCount - 1) * TRANSCRIPT_CHUNK_SIZE;
    try {
      this.storage.removeItem(TRANSCRIPTS_KEY);
    } catch {
      /* removal is best-effort: list() prefers chunks, so no duplication */
    }
  }

  list(): StoredTranscript[] {
    this.discover();
    const chunkCount = this.chunkCount ?? 0;
    if (chunkCount > 0) {
      const all: StoredTranscript[] = [];
      for (let i = 0; i < chunkCount; i++) {
        const chunk = parseEntries(this.storage.getItem(chunkKey(i)));
        if (chunk) all.push(...chunk);
      }
      return all;
    }
    // Legacy format (or empty storage); corrupt JSON falls back to [].
    return parseEntries(this.storage.getItem(TRANSCRIPTS_KEY)) ?? [];
  }

  /**
   * Test-only since #32 (clean refresh): no production consumer — boot/pipeline
   * restore was removed. Kept for the storage-only transcripts design and a
   * future history UI; do not delete in this issue.
   *
   * Still: at most the most recent `limit` entries are parsed into memory.
   * For chunked storage only the trailing chunks are read; the full history
   * stays untouched in storage.
   */
  listRecent(limit: number = TRANSCRIPT_RESTORE_LIMIT): StoredTranscript[] {
    this.discover();
    if (limit <= 0) return [];
    const chunkCount = this.chunkCount ?? 0;
    if (chunkCount === 0) {
      const legacy = parseEntries(this.storage.getItem(TRANSCRIPTS_KEY)) ?? [];
      return legacy.slice(Math.max(0, legacy.length - limit));
    }
    const collected: StoredTranscript[] = [];
    for (let i = chunkCount - 1; i >= 0 && collected.length < limit; i--) {
      const chunk = parseEntries(this.storage.getItem(chunkKey(i)));
      if (chunk) collected.unshift(...chunk);
    }
    return collected.slice(Math.max(0, collected.length - limit));
  }

  save(entry: Omit<StoredTranscript, 'savedAt' | 'id'> & { id?: string }): void {
    this.discover();
    this.migrateLegacy();
    if (this.chunkCount === null) this.chunkCount = 0;
    const record: StoredTranscript = {
      id: entry.id ?? `t-${Date.now()}-${this.chunkCount}-${this.lastChunkLength}`,
      pair: entry.pair,
      text: entry.text,
      translatedText: entry.translatedText,
      savedAt: Date.now(),
    };

    let chunkIndex: number;
    let chunk: StoredTranscript[];
    if (this.chunkCount === 0 || this.lastChunkLength >= TRANSCRIPT_CHUNK_SIZE) {
      chunkIndex = this.chunkCount;
      chunk = [record];
    } else {
      chunkIndex = this.chunkCount - 1;
      chunk = parseEntries(this.storage.getItem(chunkKey(chunkIndex))) ?? [];
      chunk.push(record);
    }

    try {
      // AC-5: exactly ONE bounded chunk is (re)serialized per save — never
      // the full transcript history.
      this.storage.setItem(chunkKey(chunkIndex), JSON.stringify(chunk));
    } catch (err) {
      // Roll back the in-memory layout so a retried save targets the same
      // chunk again; storage is left exactly as it was.
      if (chunkIndex === this.chunkCount) {
        this.chunkCount--;
        this.lastChunkLength = this.chunkCount > 0 ? TRANSCRIPT_CHUNK_SIZE : 0;
      }
      throw quotaError(err);
    }
    if (chunkIndex === this.chunkCount) {
      this.chunkCount++;
      this.lastChunkLength = chunk.length;
    } else {
      this.lastChunkLength = chunk.length;
    }
  }

  clear(): void {
    this.discover();
    const chunkCount = this.chunkCount ?? 0;
    this.storage.removeItem(TRANSCRIPTS_KEY);
    for (let i = 0; i < chunkCount; i++) this.storage.removeItem(chunkKey(i));
    this.chunkCount = 0;
    this.lastChunkLength = 0;
  }
}
