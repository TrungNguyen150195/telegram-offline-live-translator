/**
 * Capture-completeness metrics (issue #75 round 3 — AC-ASR-14 round-3 gate).
 * Deterministic, pure — sentence-splitter + fuzzy token recall.
 * Edge coverage: empty hypothesis, duplicates, punctuation-only sentences.
 */
import { describe, expect, it } from 'vitest';
import {
  splitSentences,
  sentenceCaptured,
  contentRecall,
  contentRecallStrict,
} from '../scripts/asr-bench/capture.mjs';

describe('splitSentences', () => {
  it('empty / undefined / whitespace-only reference yields no sentences', () => {
    expect(splitSentences('')).toEqual([]);
    expect(splitSentences(undefined as unknown as string)).toEqual([]);
    expect(splitSentences('   ')).toEqual([]);
  });

  it('splits on sentence terminators and keeps umlauts/ß/diacritics', () => {
    // the splitter is a RAW sentence-splitter: it does NOT normalize or drop
    // anything — punctuation-only fragments are excluded downstream by the
    // round-3 capture gate (which scores content tokens only, >=60% recall).
    expect(splitSentences('Eins. Zwei! Drei? … Schluß')).toEqual([
      'Eins.',
      'Zwei!',
      'Drei?',
      '…',
      'Schluß',
    ]);
    expect(splitSentences('Der Hund heißt Max. Er bellt laut.')).toEqual([
      'Der Hund heißt Max.',
      'Er bellt laut.',
    ]);
  });

  it('punctuation-only fragments normalize to empty and carry no content', () => {
    // '...' normalizes to nothing → the round-3 gate excludes it via
    // contentTokens().length === 0, so a punctuation-only "sentence" can
    // never inflate (or deflate) the capture metrics.
    expect(contentRecall('...', 'irgendwas')).toBe(0);
    expect(contentRecallStrict('...', 'irgendwas')).toBe(0);
  });
});

describe('sentenceCaptured', () => {
  it('perfect hypothesis (identical text) → 1.0, empty hypothesis → 0', () => {
    const ref = 'Der Hund heißt Max. Er bellt laut.';
    expect(sentenceCaptured(ref, ref)).toBe(1);
    expect(sentenceCaptured(ref, '')).toBe(0);
    expect(sentenceCaptured(ref, undefined as unknown as string)).toBe(0);
  });

  it('is order-insensitive and dedupes (set semantics over normalized tokens)', () => {
    const ref = 'der hund bellt';
    // token-order permutation in the hypothesis must not change the score
    expect(sentenceCaptured(ref, 'bellt der hund')).toBe(1);
    // half the reference tokens → 0.5
    expect(sentenceCaptured('eins zwei drei vier', 'eins zwei')).toBe(0.5);
    // duplicates in the hypothesis do NOT inflate the score
    expect(sentenceCaptured('eins zwei drei vier', 'eins eins eins eins')).toBe(0.25);
  });

  it('punctuation-only and whitespace-only references contribute nothing (0, not NaN)', () => {
    expect(sentenceCaptured('...', 'irgendwas')).toBe(0);
    expect(sentenceCaptured('   ', 'irgendwas')).toBe(0);
    expect(sentenceCaptured('', 'irgendwas')).toBe(0);
  });
});

describe('contentRecall / contentRecallStrict (round-3 PRIMARY gate metrics)', () => {
  it('token-set recall: perfect → 1.0, partial → fractional, disjoint → 0', () => {
    const ref = 'der hund bellt laut';
    expect(contentRecall(ref, ref)).toBe(1);
    expect(contentRecall(ref, 'der hund bellt')).toBe(0.75);
    expect(contentRecall(ref, 'völlig anderer text')).toBe(0);
    expect(contentRecall(ref, '')).toBe(0);
  });

  it('strict recall drops function words from BOTH sides before token math', () => {
    // 'der/die/das/ist/und' are pinned function words — must not inflate recall
    expect(contentRecallStrict('der hund und die katze', 'hund katze')).toBe(1);
    expect(contentRecallStrict('der hund', 'die katze')).toBe(0);
    expect(contentRecallStrict('', 'irgendwas')).toBe(0);
  });

  it('is deterministic across re-runs (same inputs, same numbers)', () => {
    const ref = 'Der Hund heißt Max. Er bellt laut.';
    const hyp = 'Der Hund heißt Max. Er bellt laut.';
    expect(contentRecall(ref, hyp)).toBe(contentRecall(ref, hyp));
    expect(contentRecallStrict(ref, hyp)).toBe(contentRecallStrict(ref, hyp));
  });
});
