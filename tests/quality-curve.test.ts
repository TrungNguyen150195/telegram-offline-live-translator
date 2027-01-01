/**
 * Issue #69 Part 1 — quality-over-time benchmark (AC-QC-1..6), headless.
 *
 * Pins: the reference-free garble classifier (OQ-2 ratified token-level
 * heuristic), the bucketing rules (earliest-savedAt anchor, EMPTY buckets
 * emitted, invalid savedAt quarantined), the FULL bucket-by-bucket golden
 * output BYTE-IDENTICAL to the committed fixture, and the deterministic CLI
 * contract (stdout == --out file == golden bytes, two runs identical).
 * No device, no models, no network.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUCKET_MS,
  RATIO_OUTLIER_MAX,
  RATIO_OUTLIER_MIN,
  buildQualityReport,
  garbleTokens,
  isGarbleToken,
  reportToJson,
  round4,
  sourceLangOf,
} from '../scripts/quality-curve/quality-curve.mjs';
import type { QualityReport } from '../scripts/quality-curve/quality-curve.mjs';
import type { StoredTranscript } from '../src/session/transcripts';

const DUMP_PATH = join(__dirname, 'fixtures/quality-curve-dump.json');
const GOLDEN_PATH = join(__dirname, 'fixtures/quality-curve-golden.json');
const SCRIPT_PATH = join(__dirname, '../scripts/quality-curve/quality-curve.mjs');

const loadDump = (): StoredTranscript[] => JSON.parse(readFileSync(DUMP_PATH, 'utf8')) as StoredTranscript[];

// ---------------------------------------------------------------------------
// Garble classifier (OQ-2 ratified token-level heuristic)
// ---------------------------------------------------------------------------
describe('reference-free garble classifier (AC-QC-3d / OQ-2)', () => {
  it('rule (a): <=2-char non-function-word tokens are debris; function words are exempt', () => {
    expect(isGarbleToken('xq', 'de')).toBe(true);
    expect(isGarbleToken('a', 'de')).toBe(true);
    expect(isGarbleToken('es', 'de')).toBe(false); // de function word
    expect(isGarbleToken('zu', 'de')).toBe(false);
    expect(isGarbleToken('to', 'en')).toBe(false);
    expect(isGarbleToken('ok', 'en')).toBe(false);
    expect(isGarbleToken('và', 'vi')).toBe(false);
  });

  it('rule (b): digit junk, no-vowel junk and same-char repeats', () => {
    expect(isGarbleToken('abc1', 'de')).toBe(true);
    expect(isGarbleToken('brt', 'de')).toBe(true); // >=3 chars, no vowel
    expect(isGarbleToken('bert', 'de')).toBe(false);
    expect(isGarbleToken('aaa', 'de')).toBe(true);
    expect(isGarbleToken('aa', 'de')).toBe(true); // <=2 chars, not a function word
  });

  it('rule (c): mixed scripts inside one token (Cyrillic/CJK inside Latin)', () => {
    expect(isGarbleToken('уоu', 'de')).toBe(true); // Cyrillic у+о, Latin u
    expect(isGarbleToken('d preparations', 'de')).toBe(false);
    expect(isGarbleToken('die', 'de')).toBe(false);
    expect(isGarbleToken('книга', 'ru')).toBe(false); // single-script Cyrillic is NOT flagged
    expect(garbleTokens('die уоu Dinge von gestern', 'de')).toEqual(['уоu']);
    expect(garbleTokens('eine ganz normale Äußerung', 'de')).toEqual([]);
  });

  it('rule (d): 3rd+ occurrence of a consecutively repeated token is debris', () => {
    expect(isGarbleToken('ja', 'de', 'ja', 3)).toBe(true);
    expect(isGarbleToken('ja', 'de', 'ja', 2)).toBe(false); // 2x can be real language
    expect(garbleTokens('ja ja ja ja', 'de')).toEqual(['ja', 'ja']);
    expect(garbleTokens('ja ja', 'de')).toEqual([]);
  });

  it('normalization preprocessing: punctuation/symbols never create debris', () => {
    expect(garbleTokens('Hallo, Welt!?', 'de')).toEqual([]);
    expect(garbleTokens('', 'de')).toEqual([]);
  });

  it('an unknown source language has NO function-word exemptions (over-flag safe)', () => {
    expect(garbleTokens('ab cd efgh', 'xx')).toEqual(['ab', 'cd']);
  });

  it('sourceLangOf parses the pair; a malformed pair yields null', () => {
    expect(sourceLangOf('de->en')).toBe('de');
    expect(sourceLangOf('en->de')).toBe('en');
    expect(sourceLangOf('garbage')).toBeNull();
    expect(sourceLangOf(undefined)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Bucketing (AC-QC-2)
// ---------------------------------------------------------------------------
describe('bucketing (AC-QC-2)', () => {
  const report = (): QualityReport => buildQualityReport(loadDump());

  it('anchors bucket 0 at the EARLIEST valid savedAt; numbering is wall-clock independent', () => {
    const r = report();
    expect(r.t0).toBe(1_700_000_000_000);
    expect(r.buckets[0].index).toBe(0);
    expect(r.buckets.map((b) => b.startOffsetMinutes)).toEqual([0, 10, 20, 30]);
    expect(BUCKET_MS).toBe(600_000);
  });

  it('emits EMPTY buckets with zero/null metrics (never skipped)', () => {
    const r = report();
    const empty = r.buckets.filter((b) => b.empty);
    expect(empty).toHaveLength(1);
    expect(empty[0].index).toBe(2);
    expect(empty[0]).toEqual({
      index: 2,
      startOffsetMinutes: 20,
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
    });
  });

  it('invalid savedAt lands in an explicit invalid bucket and never crashes the run', () => {
    const r = report();
    expect(r.invalidEntryCount).toBe(1);
    expect(r.invalidIds).toEqual(['e06']);
    expect(r.validEntryCount).toBe(r.entryCount - 1);
    // the invalid entry is in NO bucket
    const allBucketSegments = r.buckets.reduce((s, b) => s + (b.segmentCount as number), 0);
    expect(allBucketSegments).toBe(r.validEntryCount);
  });

  it('zero-entry and single-entry dumps still emit bucket 0 + a summary', () => {
    expect(buildQualityReport([]).buckets).toEqual([]);
    expect(buildQualityReport([]).summary.bucketCount).toBe(0);
    const single = buildQualityReport([{ id: 'x', pair: 'de->en', text: 'Eins zwei drei', translatedText: 'One two three', savedAt: 42 }]);
    expect(single.buckets).toHaveLength(1);
    expect(single.buckets[0].segmentCount).toBe(1);
    expect(single.summary.bucketCount).toBe(1);
    expect(single.summary.fragmentRate).toBe(1); // 3 words < 5 -> fragment
  });
});

// ---------------------------------------------------------------------------
// Per-bucket metrics on the committed fixture (AC-QC-3)
// ---------------------------------------------------------------------------
describe('per-bucket metrics (AC-QC-3)', () => {
  const report = (): QualityReport => buildQualityReport(loadDump());

  it('bucket 0: fragment rate counts the 1-word and 4-word fragments, excludes 5-word', () => {
    const b0 = report().buckets[0];
    expect(b0.segmentCount).toBe(5);
    expect(b0.fragmentCount).toBe(2); // 'Und.' (1w) + 'Noch ein paar heute' (4w)
    expect(b0.fragmentRate).toBe(0.4);
    expect(b0.garbleSignatures).toBe(1); // the mixed-script 'уоu' entry
    expect(b0.garbleRate).toBe(0.2);
    expect(b0.nullTranslations).toBe(1); // e05 translatedText null
  });

  it('ratio outliers use the pinned #49 bounds (< 0.3 or > 3.0), broken down per pair', () => {
    expect(RATIO_OUTLIER_MIN).toBe(0.3);
    expect(RATIO_OUTLIER_MAX).toBe(3.0);
    const r = report();
    const b0 = r.buckets[0];
    expect(b0.lengthRatio.outlierCount).toBe(1); // 'Kino' vs the 58-char source (0.069)
    expect(b0.lengthRatio.byPair['de->vi'].outlierCount).toBe(1);
    expect(b0.lengthRatio.byPair['de->en'].outlierCount).toBe(0);
    const b1 = r.buckets[1];
    expect(b1.lengthRatio.outlierCount).toBe(1); // the 'OK' echo-expansion (35.5)
  });

  it('0-word entries are excluded from the fragment rate and counted separately', () => {
    const b3 = report().buckets[3];
    expect(b3.segmentCount).toBe(3);
    expect(b3.zeroWordCount).toBe(1); // e12: empty text + empty translation
    expect(b3.fragmentCount).toBe(1); // 'Super.' only — the 0-word entry is NOT a fragment
    expect(b3.fragmentRate).toBe(round4(1 / 3));
    expect(b3.nullTranslations).toBe(1);
  });

  it('rates are rounded to the pinned 4-decimal precision', () => {
    expect(round4(1 / 3)).toBe(0.3333);
    expect(round4(2 / 3)).toBe(0.6667);
    expect(round4(null)).toBeNull();
    const summary = report().summary;
    expect(summary.fragmentRate).toBe(0.4545);
    expect(summary.garbleRate).toBe(0.0909);
  });

  it('the summary aggregates the whole session incl. the pair list', () => {
    const s = report().summary;
    expect(s.pairs).toEqual(['de->en', 'de->vi', 'en->de']);
    expect(s.segmentCount).toBe(11);
    expect(s.bucketCount).toBe(4);
    expect(s.nullTranslations).toBe(2);
    expect(s.lengthRatio.outlierCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Golden output + determinism + CLI contract (AC-QC-1/4)
// ---------------------------------------------------------------------------
describe('golden output + determinism + CLI (AC-QC-1/AC-QC-4)', () => {
  it('the FULL report is BYTE-IDENTICAL to the committed golden file', () => {
    const golden = readFileSync(GOLDEN_PATH, 'utf8');
    expect(reportToJson(buildQualityReport(loadDump()))).toBe(golden);
  });

  it('two in-process runs on the same input are byte-identical', () => {
    expect(reportToJson(buildQualityReport(loadDump()))).toBe(
      reportToJson(buildQualityReport(loadDump())),
    );
  });

  it('the CLI writes byte-identical bytes to stdout and --out; two runs identical', () => {
    const golden = readFileSync(GOLDEN_PATH, 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'quality-curve-'));
    const out1 = join(dir, 'report1.json');
    const out2 = join(dir, 'report2.json');
    const stdout1 = execFileSync(process.execPath, [SCRIPT_PATH, DUMP_PATH, '--out', out1], { encoding: 'utf8' });
    const stdout2 = execFileSync(process.execPath, [SCRIPT_PATH, DUMP_PATH, '--out', out2], { encoding: 'utf8' });
    expect(stdout1).toBe(golden);
    expect(stdout2).toBe(golden);
    expect(readFileSync(out1, 'utf8')).toBe(golden);
    expect(readFileSync(out2, 'utf8')).toBe(golden);
    // no scratch files were silently left elsewhere
    expect(existsSync(out1)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['report1.json', 'report2.json']);
  });

  it('the CLI rejects bad input with exit code 2 and no partial report', () => {
    const runCli = (args: string[]): number => {
      try {
        execFileSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' });
        return 0;
      } catch (err) {
        return (err as { status?: number }).status ?? -1;
      }
    };
    expect(runCli([])).toBe(2); // no dump path
    const dir = mkdtempSync(join(tmpdir(), 'quality-curve-'));
    const bad = join(dir, 'bad.json');
    execFileSync(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(bad)}, '{"not":"an array"}')`]);
    expect(runCli([bad])).toBe(2); // not an array
    expect(runCli([join(dir, 'missing.json')])).toBe(2); // unreadable dump
    expect(readdirSync(dir).sort()).toEqual(['bad.json']); // no report files written
  });
});
