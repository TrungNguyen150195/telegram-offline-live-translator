/**
 * Issue #69 Part 1 — quality-over-time benchmark over persisted transcripts
 * (AC-QC-1..6): the DEGRADATION claim becomes a number, and Part 2's
 * rollover is judged by whether this curve flattens.
 *
 * Input: a JSON array of `StoredTranscript` dumps — the EXACT shape
 * `TranscriptsStore` writes (src/session/transcripts.ts):
 *   { id, pair, text, translatedText, savedAt }[]
 *
 * Usage (deterministic, headless — no network, no device, no models):
 *   node scripts/quality-curve/quality-curve.mjs <dump.json> [--out report.json]
 *
 * Output: the quality-over-time curve as JSON on stdout (and, with --out,
 * byte-identical to the file). Two runs on the same input are BYTE-IDENTICAL:
 * all bucketing is relative to the dump's earliest `savedAt` (t0) — there is
 * NO Date.now()/randomness in any metric computation — and every rate is
 * rounded to a pinned precision (4 decimals).
 *
 * Metric conventions reuse the PINNED #51 tooling (scripts/asr-bench/wer.mjs,
 * imported — never re-implemented): normalizeForWer, wordCount,
 * isFragmentFinal (<5 words). The garble signal is the ratified OQ-2 default:
 * a REFERENCE-FREE token-level classifier (isGarbledClip needs a reference
 * WER, which persisted live transcripts do not have). The garble count is a
 * RELATIVE curve signal (its slope over time), not an absolute quality number.
 *
 * VISIBILITY LIMITS (AC-QC-6 — no silent overclaim). Persisted transcripts
 * CANNOT show:
 *   - MT failures: `onTranslated` is success-only; a failed translation is
 *     never persisted (it surfaces only as a UI banner).
 *   - Buffered-never-merged fragments: they persist only via their merge.
 *   - Partials: never persisted.
 *   - LLM retry/error markers: nothing about them is persisted today.
 * The curve therefore measures ASR-VISIBLE degradation (fragment rate,
 * garble signatures) + translation-shape drift (length ratios, null
 * translations) over time — NOT the MT failure rate. Segment-count dips and
 * savedAt gaps are the only failure proxy.
 *
 * KNOWN LIMIT of savedAt bucketing: a wall-clock change (DST / manual adjust)
 * mid-session distorts bucket widths; bucket boundaries are wall-clock, the
 * numbering stays stable. Documented, accepted for v1.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { normalizeForWer, wordCount, isFragmentFinal } from '../asr-bench/wer.mjs';

/** Bucket width: consecutive 10-minute windows (issue #69). */
export const BUCKET_MS = 600_000;
/** Pinned rounding precision for every emitted rate/mean (byte-stable output). */
export const RATE_PRECISION = 4;
/** Length-ratio outlier bounds (the #49 echo / hallucination-expansion classes). */
export const RATIO_OUTLIER_MIN = 0.3;
export const RATIO_OUTLIER_MAX = 3.0;

/** Round to the pinned precision; null passes through (empty-bucket metrics). */
export function round4(x) {
  if (x === null || x === undefined) return null;
  return Math.round(x * 10 ** RATE_PRECISION) / 10 ** RATE_PRECISION;
}

// ---------------------------------------------------------------------------
// Reference-free garble-signature classifier (OQ-2 ratified default)
// ---------------------------------------------------------------------------

/**
 * Common function words per source language: a <=2-char token that IS one of
 * these is normal language, not debris. Deliberately small and pinned; an
 * unknown language falls back to NO exemptions (over-flagging is acceptable
 * for a RELATIVE slope signal; under-flagging would hide degradation).
 */
export const GARBLE_FUNCTION_WORDS = {
  de: new Set([
    'und', 'oder', 'aber', 'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine',
    'einen', 'einem', 'einer', 'ich', 'du', 'er', 'sie', 'es', 'wir', 'ihr', 'in',
    'im', 'an', 'am', 'auf', 'aus', 'bei', 'mit', 'nach', 'von', 'vor', 'zu', 'zum',
    'zur', 'ist', 'sind', 'war', 'nicht', 'ja', 'nein', 'so', 'noch', 'schon', 'da',
    'dann', 'für', 'durch', 'als', 'wie', 'was', 'wer', 'wo', 'wann', 'man', 'sich',
    'haben', 'hat', 'habe', 'er', 'um', 'ohne', 'sehr', 'hier',
  ]),
  en: new Set([
    'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'by', 'for',
    'with', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'he',
    'she', 'they', 'we', 'you', 'i', 'my', 'me', 'us', 'do', 'go', 'no', 'so', 'ok',
    'if', 'up',
  ]),
  vi: new Set([
    'và', 'hoặc', 'nhưng', 'của', 'các', 'những', 'là', 'đã', 'đang', 'sẽ', 'thì',
    'mà', 'ở', 'tại', 'với', 'từ', 'đến', 'đi', 'về', 'không', 'có', 'phải', 'này',
    'kia', 'đó', 'tôi', 'bạn', 'chúng', 'họ', 'nó', 'anh', 'em', 'gì', 'ai', 'đâu',
    'khi', 'nếu', 'cho', 'bị', 'được', 'cũng', 'vẫn', 'còn', 'ra', 'vào', 'ngủ',
  ]),
};

/** Latin vowels + y + umlauts/diacritics + Cyrillic vowels that reach our transcripts. */
const VOWEL_RE = /[aeiouyàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵßаеиоуыэяё]/;
const CYRILLIC_RE = /\p{Script=Cyrillic}/u;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_RE = /\p{Script=Latin}/u;

/**
 * The token-level garble predicates (OQ-2). A normalized token is garble
 * debris when ANY holds:
 *   (a) <= 2 chars and NOT a function word of the pair's source language;
 *   (b) junk pattern: contains a digit, has no vowel at all (>= 3 chars), or
 *       is the same character repeated 3+ times ('aaa');
 *   (c) mixes scripts within one token (Cyrillic/CJK inside Latin text — the
 *       #55 evidence shows these leaks reach transcripts);
 *   (d) repeated-token debris: the 3rd+ occurrence of the same token in a
 *       consecutive run ('ja ja ja ja').
 */
export function isGarbleToken(token, lang, prevToken = null, runLength = 1) {
  if (!token) return false;
  if (/\d/.test(token)) return true; // (b) digits inside words
  const fn = GARBLE_FUNCTION_WORDS[lang];
  if (token.length <= 2 && !(fn && fn.has(token))) return true; // (a)
  if (token.length >= 3 && !VOWEL_RE.test(token)) return true; // (b) no-vowel junk
  if (/^(.)\1{2,}$/.test(token)) return true; // (b) same-char repeat
  const hasLatin = LATIN_RE.test(token);
  const hasCyrillic = CYRILLIC_RE.test(token);
  const hasCjk = CJK_RE.test(token);
  if ((hasLatin && hasCyrillic) || (hasLatin && hasCjk) || (hasCyrillic && hasCjk)) return true; // (c)
  if (prevToken !== null && token === prevToken && runLength >= 3) return true; // (d)
  return false;
}

/**
 * Garble-debris tokens (occurrences, in order) of one transcript entry's
 * source text. `lang` is the pair's source language code ('de'|'en'|'vi'|…).
 */
export function garbleTokens(text, lang) {
  const tokens = normalizeForWer(text).split(' ').filter(Boolean);
  const out = [];
  let prev = null;
  let run = 1;
  for (const token of tokens) {
    run = token === prev ? run + 1 : 1;
    if (isGarbleToken(token, lang, prev, run)) out.push(token);
    prev = token;
  }
  return out;
}

/** Source language of a StoredTranscript `pair` ('de->en' -> 'de'). */
export function sourceLangOf(pair) {
  return typeof pair === 'string' && pair.includes('->') ? pair.split('->')[0] : null;
}

// ---------------------------------------------------------------------------
// Bucketing + per-bucket metrics (AC-QC-2/3)
// ---------------------------------------------------------------------------

function median(sorted) {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function ratioStats(entries) {
  const byPair = new Map();
  const all = [];
  let outliers = 0;
  for (const e of entries) {
    // Ratio only when BOTH sides are non-empty strings; null/empty
    // translatedText is counted separately (the persistence canary).
    const ratio =
      typeof e.text === 'string' && e.text.length > 0 &&
      typeof e.translatedText === 'string' && e.translatedText.length > 0
        ? e.translatedText.length / e.text.length
        : null;
    if (ratio === null) continue;
    all.push(ratio);
    if (ratio < RATIO_OUTLIER_MIN || ratio > RATIO_OUTLIER_MAX) outliers += 1;
    const pair = typeof e.pair === 'string' ? e.pair : 'unknown';
    if (!byPair.has(pair)) byPair.set(pair, []);
    byPair.get(pair).push(ratio);
  }
  all.sort((a, b) => a - b);
  const pairStats = {};
  for (const pair of [...byPair.keys()].sort()) {
    const rs = byPair.get(pair);
    rs.sort((a, b) => a - b);
    pairStats[pair] = {
      count: rs.length,
      mean: round4(rs.reduce((s, r) => s + r, 0) / rs.length),
      median: round4(median(rs)),
      outlierCount: rs.filter((r) => r < RATIO_OUTLIER_MIN || r > RATIO_OUTLIER_MAX).length,
    };
  }
  return {
    mean: all.length ? round4(all.reduce((s, r) => s + r, 0) / all.length) : null,
    median: round4(median(all)),
    outlierCount: outliers,
    byPair: pairStats,
  };
}

/** Entry-level metrics shared by buckets and the summary. */
function entryMetrics(entries) {
  let zeroWord = 0;
  let fragments = 0;
  let garbleSignatures = 0;
  let nullTranslations = 0;
  const wordCounts = [];
  for (const e of entries) {
    const words = typeof e.text === 'string' ? wordCount(e.text) : 0;
    wordCounts.push(words);
    if (words === 0) zeroWord += 1;
    else if (isFragmentFinal(e.text)) fragments += 1;
    const lang = sourceLangOf(e.pair);
    if (typeof e.text === 'string' && lang && garbleTokens(e.text, lang).length > 0) garbleSignatures += 1;
    if (e.translatedText === null || e.translatedText === undefined || e.translatedText === '') nullTranslations += 1;
  }
  wordCounts.sort((a, b) => a - b);
  return {
    segmentCount: entries.length,
    zeroWordCount: zeroWord,
    fragmentCount: fragments,
    garbleSignatures,
    nullTranslations,
    meanWords: entries.length ? round4(wordCounts.reduce((s, w) => s + w, 0) / entries.length) : null,
    medianWords: round4(median(wordCounts)),
    lengthRatio: ratioStats(entries),
  };
}

function emptyBucketMetrics(index) {
  return {
    index,
    startOffsetMinutes: round4((index * BUCKET_MS) / 60_000),
    segmentCount: 0,
    zeroWordCount: 0,
    meanWords: null,
    medianWords: null,
    fragmentCount: 0,
    fragmentRate: null,
    garbleSignatures: 0,
    garbleRate: null,
    lengthRatio: { mean: null, median: null, outlierCount: 0, byPair: {} },
    nullTranslations: 0,
    empty: true,
  };
}

/**
 * A valid `savedAt`: a finite number. Anything else (missing, string, NaN)
 * lands in the explicit `invalid` bucket and never crashes the run (AC-QC-2).
 */
function isValidSavedAt(entry) {
  return typeof entry?.savedAt === 'number' && Number.isFinite(entry.savedAt);
}

/**
 * Build the full quality-over-time report from a StoredTranscript[] dump.
 * Pure + deterministic: bucket 0 is anchored at the EARLIEST valid savedAt;
 * empty buckets are emitted (never skipped); invalid entries are reported,
 * not dropped silently.
 */
export function buildQualityReport(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const valid = list.filter((e) => isValidSavedAt(e));
  const invalid = list.filter((e) => !isValidSavedAt(e));
  const t0 = valid.length ? Math.min(...valid.map((e) => e.savedAt)) : null;

  const grouped = new Map();
  for (const e of valid) {
    const index = Math.floor((e.savedAt - t0) / BUCKET_MS);
    if (!grouped.has(index)) grouped.set(index, []);
    grouped.get(index).push(e);
  }
  const maxIndex = grouped.size ? Math.max(...grouped.keys()) : -1;

  const buckets = [];
  for (let i = 0; i <= maxIndex; i++) {
    const bucketEntries = grouped.get(i);
    if (!bucketEntries) {
      buckets.push(emptyBucketMetrics(i)); // a gap must NOT masquerade as a flat curve
      continue;
    }
    const m = entryMetrics(bucketEntries);
    buckets.push({
      index: i,
      startOffsetMinutes: round4((i * BUCKET_MS) / 60_000),
      segmentCount: m.segmentCount,
      zeroWordCount: m.zeroWordCount,
      meanWords: m.meanWords,
      medianWords: m.medianWords,
      fragmentCount: m.fragmentCount,
      fragmentRate: round4(m.fragmentCount / m.segmentCount),
      garbleSignatures: m.garbleSignatures,
      garbleRate: round4(m.garbleSignatures / m.segmentCount),
      lengthRatio: m.lengthRatio,
      nullTranslations: m.nullTranslations,
      empty: false,
    });
  }

  const summaryMetrics = entryMetrics(valid);
  const summary = {
    bucketCount: maxIndex + 1,
    segmentCount: summaryMetrics.segmentCount,
    zeroWordCount: summaryMetrics.zeroWordCount,
    meanWords: summaryMetrics.meanWords,
    medianWords: summaryMetrics.medianWords,
    fragmentCount: summaryMetrics.fragmentCount,
    fragmentRate: summaryMetrics.segmentCount ? round4(summaryMetrics.fragmentCount / summaryMetrics.segmentCount) : null,
    garbleSignatures: summaryMetrics.garbleSignatures,
    garbleRate: summaryMetrics.segmentCount ? round4(summaryMetrics.garbleSignatures / summaryMetrics.segmentCount) : null,
    lengthRatio: summaryMetrics.lengthRatio,
    nullTranslations: summaryMetrics.nullTranslations,
    pairs: [...new Set(valid.map((e) => (typeof e.pair === 'string' ? e.pair : 'unknown')))].sort(),
  };

  return {
    schema: 'quality-curve.v1',
    bucketMinutes: BUCKET_MS / 60_000,
    ratePrecision: RATE_PRECISION,
    t0,
    entryCount: list.length,
    validEntryCount: valid.length,
    invalidEntryCount: invalid.length,
    invalidIds: invalid.map((e) => (e && typeof e.id === 'string' ? e.id : '<unnamed>')),
    buckets,
    summary,
  };
}

/** Pinned serialization: 2-space JSON + trailing newline (byte-identical runs). */
export function reportToJson(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function parseArgs(argv) {
  const args = { dumpPath: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') {
      args.out = argv[i + 1] ?? null;
      i += 1;
    } else if (!args.dumpPath) {
      args.dumpPath = argv[i];
    }
  }
  return args;
}

/**
 * CLI entry (also exported for tests). Returns the process exit code:
 * 0 on success, 2 on usage/input errors (never a partial report).
 */
export function main(argv = process.argv.slice(2)) {
  const { dumpPath, out } = parseArgs(argv);
  if (!dumpPath) {
    process.stderr.write('usage: node scripts/quality-curve/quality-curve.mjs <dump.json> [--out report.json]\n');
    return 2;
  }
  let raw;
  try {
    raw = readFileSync(dumpPath, 'utf8');
  } catch (err) {
    process.stderr.write(`quality-curve: cannot read dump: ${err.message}\n`);
    return 2;
  }
  let entries;
  try {
    entries = JSON.parse(raw);
  } catch (err) {
    process.stderr.write(`quality-curve: dump is not valid JSON: ${err.message}\n`);
    return 2;
  }
  if (!Array.isArray(entries)) {
    process.stderr.write('quality-curve: dump must be a JSON array of StoredTranscript entries\n');
    return 2;
  }
  const json = reportToJson(buildQualityReport(entries));
  if (out) {
    try {
      writeFileSync(out, json);
    } catch (err) {
      process.stderr.write(`quality-curve: cannot write --out file: ${err.message}\n`);
      return 2;
    }
  }
  process.stdout.write(json);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
