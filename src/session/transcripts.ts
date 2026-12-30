/**
 * Persistent user transcripts, stored in a namespace fully separate from the
 * model cache. Non-regression invariant: clearing cached models must NEVER
 * delete transcripts.
 */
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

export class TranscriptsStore {
  constructor(
    private readonly storage: TranscriptStorage = globalThis.localStorage,
  ) {}

  list(): StoredTranscript[] {
    const raw = this.storage.getItem(TRANSCRIPTS_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as StoredTranscript[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  save(entry: Omit<StoredTranscript, 'savedAt' | 'id'> & { id?: string }): void {
    const all = this.list();
    all.push({
      id: entry.id ?? `t-${Date.now()}-${all.length}`,
      pair: entry.pair,
      text: entry.text,
      translatedText: entry.translatedText,
      savedAt: Date.now(),
    });
    this.storage.setItem(TRANSCRIPTS_KEY, JSON.stringify(all));
  }

  clear(): void {
    this.storage.removeItem(TRANSCRIPTS_KEY);
  }
}
