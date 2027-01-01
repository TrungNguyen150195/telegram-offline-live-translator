# quality-curve (issue #69 Part 1, AC-QC)

Quality-over-time benchmark over a persisted-transcript dump — the measurement
instrument that proves (or disproves) the long-session degradation claim and
later proves the #69 silent-ASR-rollover flattens it.

## Usage

```sh
node scripts/quality-curve/quality-curve.mjs <dump.json> [--out report.json]
```

- `<dump.json>`: a JSON array of `StoredTranscript` entries — the exact shape
  `TranscriptsStore` writes (`{ id, pair, text, translatedText, savedAt }`).
- Deterministic and headless: bucketing is anchored at the dump's EARLIEST
  `savedAt` (no `Date.now()`, no randomness); two runs are byte-identical.
- Emits the curve JSON on stdout and (with `--out`) to a file (identical bytes).

## Metrics per 10-minute bucket

- segment count, mean/median words per segment (`wordCount`, #51 conventions)
- fragment rate: share of segments with 1..4 words (`isFragmentFinal`, #51);
  0-word entries excluded and counted separately
- garble-signature count + rate: the ratified reference-free token-level
  classifier (OQ-2) over `normalizeForWer`-normalized source text
- translation-length ratio (`translatedText.length / text.length`), mean/median
  per bucket AND per pair, plus outlier count (ratio < 0.3 or > 3.0 — the #49
  echo / hallucination-expansion classes)
- null/empty `translatedText` count (persistence canary)
- empty buckets are EMITTED (zero/null metrics) — a silent gap must never
  masquerade as a flat curve; entries with invalid `savedAt` land in an
  explicit `invalid` quarantine and never crash the run

## What the curve CANNOT show (AC-QC-6)

Persisted transcripts have no MT-failure records (`onTranslated` is
success-only), no buffered-never-merged fragments (they persist only via
their merge), no partials, and no LLM retry/error markers. The curve measures
ASR-visible degradation + translation-shape drift over time — NOT the MT
failure rate (segment-count dips and `savedAt` gaps are the proxy).

## Golden test

`tests/quality-curve.test.ts` pins the full bucket-by-bucket output of
`tests/fixtures/quality-curve-dump.json` BYTE-IDENTICAL to
`tests/fixtures/quality-curve-golden.json`, plus the classifier edge cases
and the CLI contract.
