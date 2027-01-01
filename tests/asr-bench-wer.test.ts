/**
 * scripts/asr-bench/wer.mjs — the PINNED WER tooling for the issue #51
 * ASR benchmark (AC-ASR-2: one tool, the same number for every arm).
 * The benchmark runner itself is exercised out-of-band (it shells out to
 * whisper-cli and downloads corpus audio); the WER/classifier logic that
 * produces the report numbers is what must be provably correct here.
 */
import { describe, expect, it } from 'vitest';
import {
  normalizeForWer,
  wordEditDistance,
  clipWer,
  wordCount,
  isGarbledClip,
  isFragmentFinal,
} from '../scripts/asr-bench/wer.mjs';

describe('normalizeForWer', () => {
  it('lowercases, strips punctuation/symbols, keeps umlauts, ß and Vietnamese diacritics', () => {
    expect(normalizeForWer('Hallo, Welt!')).toBe('hallo welt');
    expect(normalizeForWer('Der Zug — „verspätet“ …')).toBe('der zug verspätet');
    expect(normalizeForWer('Straße & Bánh mì')).toBe('straße bánh mì');
    expect(normalizeForWer('Zwischen 22:00 und 11:00 Uhr')).toBe('zwischen 22 00 und 11 00 uhr');
    expect(normalizeForWer(undefined as unknown as string)).toBe('');
  });
});

describe('wordEditDistance / clipWer', () => {
  it('levenshtein: sub/delete/insert each cost 1', () => {
    expect(wordEditDistance(['a', 'b', 'c'], ['a', 'x', 'c'])).toBe(1); // substitution
    expect(wordEditDistance(['a', 'b', 'c'], ['a', 'c'])).toBe(1); // deletion
    expect(wordEditDistance(['a', 'c'], ['a', 'b', 'c'])).toBe(1); // insertion
    expect(wordEditDistance([], ['a', 'b'])).toBe(2);
    expect(wordEditDistance(['a'], [])).toBe(1);
  });

  it('clipWer: distance / reference words; punctuation + casing do not count', () => {
    expect(clipWer('Der Hund heißt Max.', 'der hund heißt max')).toEqual({
      distance: 0, refWords: 4, hypWords: 4, wer: 0,
    });
    // number normalization is NOT applied (both "zehntausend" vs "10.000" count) —
    // this is the pinned convention; it hits every arm identically
    expect(clipWer('vor 10.000 Jahren', 'vor zehntausend Jahren').wer).toBe(0.5);
    expect(clipWer('', 'anything').wer).toBe(0); // empty reference: WER undefined -> 0
  });
});

describe('fragment + garble classifiers (the #49 taxonomy proxies)', () => {
  it('micro-fragment final: 1-4 words, not 0, not >=5', () => {
    expect(isFragmentFinal('Und.')).toBe(true);
    expect(isFragmentFinal('Und da hatte ich.')).toBe(true);
    expect(isFragmentFinal('ein zwei drei vier fünf')).toBe(false);
    expect(isFragmentFinal('')).toBe(false);
  });

  it('garble clip: WER > 0.5 (mostly-lost-reference proxy)', () => {
    expect(isGarbledClip(0.5)).toBe(false);
    expect(isGarbledClip(0.51)).toBe(true);
    expect(isGarbledClip(1)).toBe(true);
  });

  it('wordCount (apostrophe contractions stay one word)', () => {
    expect(wordCount('Und.')).toBe(1);
    expect(wordCount('das war\u0027s schön')).toBe(3);
    expect(wordCount("Das war's schön")).toBe(3);
  });
});
