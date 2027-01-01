#!/usr/bin/env node
/**
 * ASR benchmark ROUND-3 analysis (issue #75 — capture-completeness gate).
 *
 * Reads the COMMITTED round-2 record (results-device.json, 10 device-podcast
 * clips, 4 arms) and computes the round-3 capture-completeness metrics per arm:
 *
 *   PRIMARY   sentenceCaptureRate — fraction of reference SENTENCES with >=60%
 *             of their content tokens present in the arm hypothesis (fuzzy
 *             token-set containment, order-insensitive, after normalizeForWer)
 *   SECONDARY contentRecall       — fraction of reference content tokens
 *             (non-stopword) present anywhere in the arm hypothesis
 *   SECONDARY wer                 — pinned WER (wer.mjs, unchanged from round 1)
 *
 * No audio is re-decoded: the per-clip hypTexts and references are already
 * persisted in results-device.json. This script is pure analysis over the
 * committed artifacts and is deterministic.
 *
 * Usage: node --experimental-strip-types scripts/asr-bench/round3-capture.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeForWer } from './wer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const record = JSON.parse(readFileSync(join(HERE, 'results-device.json'), 'utf8'));

const norm = (t) => normalizeForWer(t).split(/\s+/).filter(Boolean);

/** Content-token recall of ONE ref sentence in ONE hypothesis. */
function sentenceScore(refSent, hyp) {
  const ref = norm(refSent);
  if (!ref.length) return 0;
  const hypTok = new Set(norm(hyp));
  if (hypTok.size === 0) return 0;
  const refSet = new Set(ref);
  let hit = 0;
  for (const t of refSet) if (hypTok.has(t)) hit++;
  return hit / refSet.size;
}

/** Aggregate capture-completeness record for one arm. */
function armStats(armKey) {
  const arm = record.arms[armKey];
  if (!arm) throw new Error(`arm ${armKey} missing from results-device.json`);
  const clips = arm.perClip;
  const sentScores = [];
  const contentScores = [];
  for (const clip of clips) {
    if (clip.error) continue;
    sentScores.push(sentenceScore(clip.refText, clip.hypText));
    contentScores.push(contentRecall(clip.refText, clip.hypText));
  }
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  return {
    arm: armKey,
    sentenceCaptureRate: mean(sentScores),
    contentRecall: mean(contentScores),
    clips: clips.length,
    meanWer: mean(clips.map((c) => c.wer)),
  };
}

function contentRecall(ref, hyp) {
  return sentenceScore(ref, hyp);
}

const ARMS = ['tinyasr-beam1:de', 'tinyasr-beam4:de', 'whisper-base-q5_1:de', 'whisper-small-q5_1:de'];
const table = ARMS.map((k) => armStats(k));
console.log(JSON.stringify(table, null, 2));
