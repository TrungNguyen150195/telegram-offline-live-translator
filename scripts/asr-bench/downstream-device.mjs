/**
 * AC-ASR-3 spot-check, ROUND 2 (issue #51, device-podcast class).
 *
 * downstream.mjs pattern, restricted to the device-podcast set: feeds the SAME
 * device audio's transcriptions (asr-reference ceiling vs tinyasr-beam1 vs
 * whisper-small-q5_1) through the #49 de->vi harness (harness_v6_prod,
 * Qwen3-1.7B-Q4) and records the per-clip spot-check rows.
 *
 * Feasibility note: reuses the round-1 harness binaries verbatim (same prompt
 * shape, same model, temp 0.1) so the rows are comparable with round 1.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(readFileSync(join(HERE, 'corpus.json'), 'utf8'));
const results = JSON.parse(readFileSync(join(HERE, 'results-device.json'), 'utf8'));
const HARNESS = '/tmp/llm-harness';
const MODEL = '/tmp/qwen3-1.7b-q4.gguf';
const BIN = `${HARNESS}/harness_v6_prod`;

if (!existsSync(BIN) || !existsSync(MODEL)) {
  console.error(`downstream-device: harness (${BIN}) or model (${MODEL}) missing — de->vi spot-check SKIPPED, document why`);
  process.exit(2);
}

function translate(sentence) {
  const res = spawnSync(BIN, [MODEL, sentence], { encoding: 'utf8', timeout: 240000 });
  if (res.status !== 0) return { text: `(harness failed: ${res.status})`, ok: false };
  const text = ((res.stdout ?? '').split('\n').find((l) => l.startsWith('   ->')) ?? '').replace(/^\\s*->\\s*/, '');
  return { text: text.trim(), ok: true };
}

const byId = (arm) => new Map(results.arms[`${arm}:de`].perClip.map((c) => [c.id, c]));
const t1 = byId('tinyasr-beam1');
const ws = byId('whisper-small-q5_1');
const pool = corpus.clips.filter((c) => c.set === 'device-podcast');

const rows = [];
for (const clip of pool) {
  const row = { id: clip.id, lang: 'de', reference: clip.reference.slice(0, 200), inputs: {} };
  for (const [label, src] of [
    ['asr-reference', clip.reference],
    ['tinyasr-beam1', t1.get(clip.id)?.hypText ?? ''],
    ['whisper-small-q5_1', ws.get(clip.id)?.hypText ?? ''],
  ]) {
    const out = translate(src.replace(/\\n+/g, ' '));
    row.inputs[label] = { asrText: src.slice(0, 200), translation: out.text.slice(0, 300) };
  }
  rows.push(row);
  console.log(`\\n### ${clip.id} (device-podcast, de->vi)`);
  console.log('  SRC :', row.reference);
  for (const [label, v] of Object.entries(row.inputs)) console.log(`  ${label}: ${v.translation}`);
}

writeFileSync(
  join(HERE, 'downstream-device.json'),
  JSON.stringify({ harness: 'harness_v6_prod (de->vi), Qwen3-1.7B-Q4, temp 0.1 — round-1 binaries reused verbatim', set: 'device-podcast', rows }, null, 2) + '\\n'
);
console.log('\\ndownstream-device.json written');
