/** AC-8 / AC-16: language-switch state handling and backgrounding semantics. */
import { describe, expect, it } from 'vitest';
import {
  initialSessionState,
  reduceSession,
} from '../src/session/sessionStore';
import { TranscriptsStore, TRANSCRIPTS_KEY } from '../src/session/transcripts';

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
    expect(backing.has(TRANSCRIPTS_KEY)).toBe(true);
    store.clear();
    expect(store.list()).toEqual([]);
  });
});
