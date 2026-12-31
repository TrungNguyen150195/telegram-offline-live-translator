/** AC-8 / AC-16: language-switch state handling and backgrounding semantics. */
import { describe, expect, it } from 'vitest';
import {
  CAPTION_WINDOW_CAP,
  initialSessionState,
  reduceSession,
} from '../src/session/sessionStore';
import type { Caption } from '../src/shared/types';
import {
  TranscriptsStore,
  TRANSCRIPTS_KEY,
} from '../src/session/transcripts';
import { AppError, ErrorCode, toAppError } from '../src/shared/errors';

describe('sessionStore', () => {
  it('partial updates upsert by segment id and stay marked partial (AC-5)', () => {
    let s = initialSessionState('de->en');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hal', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo w', pair: 'de->en', generation: 0 });
    expect(s.captions).toHaveLength(1);
    expect(s.captions[0]).toMatchObject({ sourceText: 'hallo w', isPartial: true });
  });

  it('final replaces the partial and keeps translation empty until MT (AC-5/AC-6)', () => {
    let s = initialSessionState();
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'FINAL', segmentId: 's1', text: 'hallo welt', pair: 'de->en', generation: 0 });
    expect(s.captions[0]).toMatchObject({ sourceText: 'hallo welt', isPartial: false, translatedText: null });
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's1', translatedText: 'hello world', generation: 0 });
    expect(s.captions[0].translatedText).toBe('hello world');
  });

  it('language switch clears captions and bumps generation (AC-8)', () => {
    let s = initialSessionState('de->en');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'SWITCH_PAIR', pair: 'en->de' });
    expect(s.pair).toBe('en->de');
    expect(s.captions).toEqual([]);
    expect(s.generation).toBe(1);
    expect(s.phase).toBe('recording'); // mid-session switch keeps phase
  });

  it('drops late results from the old pair after a switch (AC-8)', () => {
    let s = initialSessionState('de->en');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's1', text: 'hallo', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'SWITCH_PAIR', pair: 'de->vi' });
    // In-flight events from the old generation/pair must not appear.
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's2', text: 'stale', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'FINAL', segmentId: 's1', text: 'hallo welt', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's1', translatedText: 'hello world', generation: 0 });
    expect(s.captions).toEqual([]);
  });

  it('stop preserves the transcript (AC-16)', () => {
    let s = initialSessionState();
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'FINAL', segmentId: 's1', text: 'text kept', pair: 'de->en', generation: 0 });
    s = reduceSession(s, { type: 'STOP' });
    expect(s.phase).toBe('stopped');
    expect(s.captions[0].sourceText).toBe('text kept');
  });

  it('pause/resume only from valid phases (AC-16)', () => {
    let s = initialSessionState();
    s = reduceSession(s, { type: 'PAUSE' });
    expect(s.phase).toBe('idle');
    s = reduceSession(s, { type: 'START' });
    s = reduceSession(s, { type: 'PAUSE' });
    expect(s.phase).toBe('paused');
    s = reduceSession(s, { type: 'RESUME' });
    expect(s.phase).toBe('recording');
  });

  it('rapid back-to-back switching keeps generations distinct (edge case)', () => {
    let s = initialSessionState();
    s = reduceSession(s, { type: 'SWITCH_PAIR', pair: 'en->de' });
    s = reduceSession(s, { type: 'SWITCH_PAIR', pair: 'vi->de' });
    s = reduceSession(s, { type: 'SWITCH_PAIR', pair: 'de->vi' });
    expect(s.generation).toBe(3);
    expect(s.captions).toEqual([]);
  });
});

describe('TranscriptsStore', () => {
  it('stores and lists transcripts in a separate namespace', () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, v),
      removeItem: (k: string) => void backing.delete(k),
    } as unknown as Storage;
    const store = new TranscriptsStore(storage);
    store.save({ pair: 'de->en', text: 'hallo', translatedText: 'hello' });
    expect(store.list()).toHaveLength(1);
    // Issue #24 (AC-5): saves land in bounded chunk keys under the same
    // namespace (the legacy single key is only read for old data).
    expect(backing.has(`${TRANSCRIPTS_KEY}.chunk.0`)).toBe(true);
    store.clear();
    expect(store.list()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Issue #24 — renderer OOM: bounded render state + batched quota-safe
// transcript persistence (AC-1/AC-2/AC-5/AC-6). Headless, fake storage.
// ---------------------------------------------------------------------------

function makeStorage() {
  const backing = new Map<string, string>();
  const setCalls: Array<{ key: string; value: string }> = [];
  return {
    storage: {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        setCalls.push({ key: k, value: v });
        backing.set(k, v);
      },
      removeItem: (k: string) => void backing.delete(k),
    },
    backing,
    setCalls,
  };
}

describe('caption render window (issue #24, AC-1)', () => {
  it('retains at most the most recent 200 captions', () => {
    let s = initialSessionState();
    s = reduceSession(s, { type: 'START' });
    for (let i = 0; i < CAPTION_WINDOW_CAP + 20; i++) {
      s = reduceSession(s, { type: 'FINAL', segmentId: `s${i}`, text: `t${i}`, pair: 'de->en', generation: 0 });
    }
    expect(s.captions).toHaveLength(CAPTION_WINDOW_CAP);
    expect(s.captions[0].id).toBe('s20'); // oldest 20 evicted
    expect(s.captions[s.captions.length - 1].id).toBe(`s${CAPTION_WINDOW_CAP + 19}`);
  });

  it('late TRANSLATED for an evicted id is dropped (no phantom re-insertion)', () => {
    let s = initialSessionState();
    s = reduceSession(s, { type: 'START' });
    for (let i = 0; i < CAPTION_WINDOW_CAP + 1; i++) {
      s = reduceSession(s, { type: 'FINAL', segmentId: `s${i}`, text: `t${i}`, pair: 'de->en', generation: 0 });
    }
    const before = s.captions.length;
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's0', translatedText: 'late', generation: 0 });
    expect(s.captions).toHaveLength(before);
    expect(s.captions.some((c) => c.id === 's0')).toBe(false);
  });

  it('in-window upserts and provisional translation semantics are unchanged', () => {
    let s = initialSessionState();
    s = reduceSession(s, { type: 'START' });
    for (let i = 0; i < CAPTION_WINDOW_CAP; i++) {
      s = reduceSession(s, { type: 'FINAL', segmentId: `s${i}`, text: `t${i}`, pair: 'de->en', generation: 0 });
    }
    // Oldest RETAINED id still updates in place.
    s = reduceSession(s, { type: 'PARTIAL', segmentId: 's0', text: 't0 updated', pair: 'de->en', generation: 0 });
    expect(s.captions).toHaveLength(CAPTION_WINDOW_CAP);
    expect(s.captions[0]).toMatchObject({ id: 's0', sourceText: 't0 updated' });
    s = reduceSession(s, { type: 'TRANSLATED', segmentId: 's0', translatedText: 'hello', generation: 0, provisional: true });
    expect(s.captions[0].provisionalTranslation).toBe('hello');
  });
});

describe('boot restore (issue #24, AC-2)', () => {
  it('RESTORE caps the restored captions to the most recent window', () => {
    const entries: Caption[] = Array.from({ length: 250 }, (_, i) => ({
      id: `c${i}`,
      sourceText: `src ${i}`,
      translatedText: `dst ${i}`,
      isPartial: false,
      pair: 'de->en' as const,
      generation: 0,
    }));
    const s = reduceSession(initialSessionState(), { type: 'RESTORE', captions: entries });
    expect(s.captions).toHaveLength(CAPTION_WINDOW_CAP);
    expect(s.captions[0].id).toBe('c50');
    expect(s.captions[s.captions.length - 1].id).toBe('c249');
    expect(s.generation).toBe(0);
  });
});

describe('TranscriptsStore batching (issue #24, AC-5)', () => {
  it('appends bounded chunks: full history round-trips without full re-serialization', () => {
    const { storage, backing, setCalls } = makeStorage();
    const store = new TranscriptsStore(storage);
    const N = 120;
    for (let i = 0; i < N; i++) {
      store.save({ pair: 'de->en', text: `source-${i}`, translatedText: `trans-${i}` });
    }
    const all = store.list();
    expect(all).toHaveLength(N);
    expect(all[0]).toMatchObject({ text: 'source-0', translatedText: 'trans-0' });
    expect(all[N - 1].text).toBe(`source-${N - 1}`);
    // One bounded write per save; each payload is a single chunk, never the
    // full history.
    expect(setCalls).toHaveLength(N);
    const fullJson = JSON.stringify(all);
    for (const call of setCalls) {
      expect(call.value.length).toBeLessThan(fullJson.length / 2);
      // No payload spans two chunks: never contains the first AND a late entry.
      expect(call.value.includes('source-0') && call.value.includes(`source-${N - 1}`)).toBe(false);
    }
    expect(backing.has(TRANSCRIPTS_KEY)).toBe(false); // pure chunk format
  });

  it('legacy single-key storage stays readable and migrates once on first save', () => {
    const { storage, backing, setCalls } = makeStorage();
    const legacy = [
      { id: 'a', pair: 'de->en', text: 'alt', translatedText: 'hello', savedAt: 1 },
      { id: 'b', pair: 'de->en', text: 'welt', translatedText: 'world', savedAt: 2 },
    ];
    backing.set(TRANSCRIPTS_KEY, JSON.stringify(legacy));
    const store = new TranscriptsStore(storage);
    expect(store.list()).toHaveLength(2); // legacy readable before migration
    setCalls.length = 0;
    store.save({ pair: 'de->en', text: 'neu', translatedText: 'new' });
    const all = store.list();
    expect(all.map((t) => t.text)).toEqual(['alt', 'welt', 'neu']); // no dupes
    expect(backing.has(TRANSCRIPTS_KEY)).toBe(false); // migrated to chunks
    expect(setCalls.every((c) => c.key.startsWith(`${TRANSCRIPTS_KEY}.chunk.`))).toBe(true);
  });

  it('listRecent returns only the most recent limit entries (AC-2)', () => {
    const { storage } = makeStorage();
    const store = new TranscriptsStore(storage);
    for (let i = 0; i < 120; i++) {
      store.save({ pair: 'de->en', text: `source-${i}`, translatedText: null });
    }
    expect(store.listRecent()).toHaveLength(120);
    const recent = store.listRecent(30);
    expect(recent).toHaveLength(30);
    expect(recent[0].text).toBe('source-90');
    expect(recent[29].text).toBe('source-119');
  });

  it('a corrupt chunk is skipped without breaking the rest (edge case)', () => {
    const { storage, backing } = makeStorage();
    const store = new TranscriptsStore(storage);
    for (let i = 0; i < 60; i++) {
      store.save({ pair: 'de->en', text: `source-${i}`, translatedText: null });
    }
    backing.set(`${TRANSCRIPTS_KEY}.chunk.0`, '{"corrupt');
    const all = store.list();
    expect(all).toHaveLength(10);
    expect(all[0].text).toBe('source-50');
  });
});

describe('TranscriptsStore quota safety (issue #24, AC-6)', () => {
  it('setItem failure surfaces as StorageQuotaExceeded (taxonomy), state stays consistent', () => {
    const { storage, backing, setCalls } = makeStorage();
    const store = new TranscriptsStore(storage);
    store.save({ pair: 'de->en', text: 'first', translatedText: null });
    expect(store.list()).toHaveLength(1);

    // Quota is now exhausted.
    const originalSet = storage.setItem;
    storage.setItem = () => {
      const err = new Error('QuotaExceededError');
      err.name = 'QuotaExceededError';
      throw err;
    };
    expect(() => store.save({ pair: 'de->en', text: 'second', translatedText: null })).toThrowError(AppError);
    try {
      store.save({ pair: 'de->en', text: 'second', translatedText: null });
    } catch (err) {
      const appErr = toAppError(err);
      expect(appErr.code).toBe(ErrorCode.StorageQuotaExceeded);
      expect(appErr.retryable).toBe(true);
    }
    // Nothing was corrupted: previously saved history intact, no partial chunk.
    expect(store.list()).toHaveLength(1);
    expect(setCalls).toHaveLength(1);
    // Session continues: once space is freed the next save works again.
    storage.setItem = originalSet;
    store.save({ pair: 'de->en', text: 'third', translatedText: null });
    expect(store.list().map((t) => t.text)).toEqual(['first', 'third']);
    expect(backing.has(TRANSCRIPTS_KEY)).toBe(false);
  });
});
