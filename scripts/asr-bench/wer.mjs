/**
 * Word-error-rate tooling for the ASR benchmark (issue #51, AC-ASR-2).
 *
 * ONE pinned WER implementation shared by every arm — the same number for
 * every arm, deterministic, no external dependency (edit distance over
 * NORMALIZED word sequences). Tested in tests/asr-bench-wer.test.ts.
 */

/**
 * Normalize a transcript for WER: lowercase (case carries no WER signal for
 * our arms), strip punctuation/symbols (tinyasr re-punctuates finals via
 * finalizeText; whisper adds its own), collapse whitespace. Keeps umlauts,
 * ß and Vietnamese diacritics as-is — they ARE the words.
 */
export function normalizeForWer(text) {
  return (text ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, '') // contractions stay ONE word (war's -> wars)
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Levenshtein edit distance over two word arrays (sub/delete/insert = 1). */
export function wordEditDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1, // delete
        cur[j - 1] + 1, // insert
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), // substitute
      );
    }
    prev = cur;
  }
  return prev[n];
}

/** WER of one clip (hypothesis vs reference). */
export function clipWer(reference, hypothesis) {
  const ref = normalizeForWer(reference).split(' ').filter(Boolean);
  const hyp = normalizeForWer(hypothesis).split(' ').filter(Boolean);
  const distance = wordEditDistance(ref, hyp);
  return { distance, refWords: ref.length, hypWords: hyp.length, wer: ref.length ? distance / ref.length : 0 };
}

/** Word count of a normalized transcript (for the micro-fragment classifier). */
export function wordCount(text) {
  return normalizeForWer(text).split(' ').filter(Boolean).length;
}

/**
 * "Garble-class" clip heuristic for the podcast-style set (issue #49 failure
 * classes): a clip counts as garbled when the recognizer's output has drifted
 * so far that most reference words are gone — WER > 50% on the clip. This is
 * an AUTOMATED proxy for the #49 human taxonomy (garbled source text /
 * invented words); per-clip WERs are also written to results.json so the
 * report can show the worst offenders verbatim.
 */
export function isGarbledClip(wer) {
  return wer > 0.5;
}

/** Micro-fragment final: fewer than 5 words (the #49 fragment class). */
export function isFragmentFinal(text) {
  const words = wordCount(text);
  return words > 0 && words < 5;
}
