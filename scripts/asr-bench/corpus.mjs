/**
 * Fixed benchmark corpus generator (issue #51, AC-ASR-1).
 *
 * Selects a DETERMINISTIC clip set from the FLEURS test split (CC-BY-4.0,
 * google/fleurs on Hugging Face) and writes the committed manifest
 * `corpus.json` (clip id, language, set, FLEURS filename, reference
 * transcripts). The AUDIO is fetched by scripts/asr-bench/fetch-corpus.mjs
 * into a gitignored fixtures dir — no binaries in the repo.
 *
 * Selection (deterministic: FLEURS test TSV row order = increasing clip id):
 *   de-fleurs-*   32 clips  — the >= 30 German read-speech requirement
 *   de-podcast-*  10 clips  — podcast-style proxy: selected for the #49 garble
 *                             classes (compound nouns, proper nouns, idioms)
 *                             from the REMAINING de pool (see classifyDe)
 *   de-frag-*      5 clips  — micro-fragment-prone utterances (reference < 5
 *                             words — the #49 "Und." failure class)
 *   vi-fleurs-*   20 clips  — the >= 20 Vietnamese requirement
 *
 * Honest-proxy note (recorded in REPORT.md too): the "podcast-style" set is
 * FLEURS de clips CLASS-SELECTED for the #49 failure classes — real podcast
 * audio is not redistributable, so the fixed public corpus uses class-matched
 * read speech; the device re-run (AC-ASR-14) covers real podcast audio.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wordCount } from './wer.mjs';
import { devicePodcastClips } from './device-corpus.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, 'fixtures');
const DE_TSV = process.env.DE_TSV ?? join(FX, 'de_test.tsv');
const VI_TSV = process.env.VI_TSV ?? join(FX, 'vi_test.tsv');

// FLEURS TSVs are HEADER-LESS; documented column order:
//   0 id, 1 filename, 2 raw_transcription, 3 transcription, 4 num_samples, 5 gender
function readTsv(path) {
  const rows = readFileSync(path, 'utf8').split('\n').filter((l) => l.length > 0);
  return rows.map((row) => {
    const cells = row.split('\t');
    return { id: cells[0], filename: cells[1], raw_transcription: cells[2], transcription: cells[3] };
  });
}

/** The #49 garble classes present in a German reference (heuristic classifier). */
function classifyDe(raw) {
  const classes = [];
  const words = raw.split(/\s+/);
  // compound nouns: long in-word capitals (Donnerstagsgespräch) or 20+ char words
  if (raw.split(/\s+/).some((w) => w.replace(/\p{P}/gu, '').length >= 20) || /[a-zäöüß][A-ZÄÖÜ]/.test(raw.replace(/\s/g, '')))
    classes.push('compound');
  // proper nouns: capitalized word NOT at a sentence start
  const midCaps = words.filter((w, i) => i > 0 && /^[A-ZÄÖÜ]/.test(w) && !/\.$/.test(words[i - 1]));
  const properNouns = words.filter((w) => /^[A-ZÄÖÜ][a-zäöüß]{2,}$/.test(w));
  if (properNouns.length > 0 && (midCaps.length > 0 || properNouns.length >= 2)) classes.push('proper-noun');
  // idioms: fixed multi-word expressions heuristics (goes/ging/gesehen wird...)
  if (/\b(ging|gingen|ins Kino gehen|spazieren|Bescheid sagen|es kommt vor|unter vier Augen)\b/i.test(raw)) classes.push('idiom');
  return classes;
}

const de = readTsv(DE_TSV);
const vi = readTsv(VI_TSV);
// FLEURS test TSVs contain MULTIPLE AUDIO TAKES per transcription (862 de rows,
// only ~347 unique sentences) — the corpus selects each transcription ONCE.
function uniqueByTranscription(rows) {
  const seen = new Set();
  return rows.filter((r) => {
    if (seen.has(r.raw_transcription)) return false;
    seen.add(r.raw_transcription);
    return true;
  });
}
const deU = uniqueByTranscription(de);
const viU = uniqueByTranscription(vi);

const clips = [];
const used = new Set();
function push(set, rec, lang) {
  if (used.has(rec.filename)) throw new Error(`clip reused: ${rec.filename}`);
  used.add(rec.filename);
  clips.push({
    id: `${set}-${String(clips.filter((c) => c.set === set).length + 1).padStart(2, '0')}`,
    set,
    lang,
    source: 'FLEURS test split (google/fleurs, CC-BY-4.0)',
    fleursId: rec.id,
    file: rec.filename,
    reference: rec.raw_transcription,
    werReference: rec.transcription,
    ...(set === 'de-podcast' ? { garbleClasses: classifyDe(rec.raw_transcription) } : {}),
  });
}

// de read-speech: first 32 unique sentences (deterministic TSV order)
for (const rec of deU.slice(0, 32)) push('de-fleurs', rec, 'de');
// de podcast-style proxy: scan the REST for garble-class clips
for (const rec of deU.slice(32)) {
  if (clips.filter((c) => c.set === 'de-podcast').length >= 10) break;
  if (wordCount(rec.raw_transcription) < 6) continue; // keep podcast clips sentence-y
  const classes = classifyDe(rec.raw_transcription);
  if (classes.length === 0) continue;
  push('de-podcast', rec, 'de');
}
// de micro-fragments: the REAL #49 fragment utterances (device evidence), synthesized
// by macOS `say` (Anna voice, 16 kHz mono wav) in fetch-corpus.mjs — FLEURS contains
// NO sub-5-word clips (verified), so the fragment class cannot be sourced from it.
const FRAGMENTS = ['Und.', 'Und da hatte ich.', 'Noch ein paar.', 'Ja genau.', 'Das war\u0027s.'];
for (const text of FRAGMENTS) {
  clips.push({
    id: `de-frag-${String(clips.filter((c) => c.set === 'de-frag').length + 1).padStart(2, '0')}`,
    set: 'de-frag',
    lang: 'de',
    source: 'macOS say TTS (Anna voice, 16 kHz mono wav) — synthesized, reference = the spoken text',
    fleursId: null,
    file: `synthetic-de-frag-${clips.filter((c) => c.set === 'de-frag').length + 1}.wav`,
    reference: text,
    werReference: text,
  });
}
// vi read-speech: first 20 unique sentences
for (const rec of viU.slice(0, 20)) push('vi-fleurs', rec, 'vi');

// device-podcast (round 2, AC-ASR-14): REAL podcast audio captured via the
// MacBook speaker->mic acoustic chain. Metadata (references + pinned digests)
// lives in device-corpus.mjs so the manifest stays deterministic/regenerate-safe
// without the gitignored fixtures.
clips.push(...devicePodcastClips());

const out = {
  description: 'Issue #51 fixed ASR benchmark corpus (AC-ASR-1) + round-2 device-podcast class (AC-ASR-14 input). Audio fetched by fetch-corpus.mjs / captured locally (gitignored); references committed.',
  license: 'FLEURS test split, CC-BY-4.0 (https://huggingface.co/datasets/google/fleurs); device-podcast clips = locally captured podcast audio, not redistributed',
  generatedBy: 'scripts/asr-bench/corpus.mjs — deterministic TSV-order selection + device-corpus.mjs constants',
  counts: {
    de: clips.filter((c) => c.lang === 'de').length,
    vi: clips.filter((c) => c.lang === 'vi').length,
    bySet: Object.fromEntries([...new Set(clips.map((c) => c.set))].map((s) => [s, clips.filter((c) => c.set === s).length])),
  },
  clips,
};
writeFileSync(join(HERE, 'corpus.json'), JSON.stringify(out, null, 2) + '\n');
console.log('corpus.json:', JSON.stringify(out.counts));
if (!existsSync(DE_TSV)) throw new Error('fixtures missing — run fetch-corpus.mjs first');
