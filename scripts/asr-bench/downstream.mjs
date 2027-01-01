/**
 * AC-ASR-3 — downstream translation battery: feeds the SAME AUDIO's
 * transcriptions (ASR-reference ceiling vs tinyasr-beam1 vs the best whisper
 * arm) through the #49 translation harnesses (/tmp/llm-harness/harness_v6_prod
 * for de->vi few-shot, harness_v5_fewshot for vi->de) and records the
 * per-clip spot-check rows graded with the #49 taxonomy
 * (correct / garbled-echo / invented). Writes downstream.json.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(readFileSync(join(HERE, 'corpus.json'), 'utf8'));
const results = JSON.parse(readFileSync(join(HERE, 'results.json'), 'utf8'));
const HARNESS = '/tmp/llm-harness';
const MODELS = { de: '/tmp/qwen3-1.7b-q4.gguf', vi: '/tmp/qwen3-1.7b-q4.gguf' };
const BIN = { de: `${HARNESS}/harness_v6_prod`, vi: `${HARNESS}/harness_v5_fewshot` };
const ARMS_PER_LANG = { de: ['tinyasr-beam1', 'whisper-small-q5_1'], vi: ['tinyasr-beam1', 'whisper-base-q5_1'] };
const PICK = process.env.PICK
  ? Object.fromEntries(Object.entries(JSON.parse(process.env.PICK)).map(([k, v]) => [k, v]))
  : null;

function translate(lang, sentence) {
  const res = spawnSync(BIN[lang], [MODELS[lang], sentence], { encoding: 'utf8', timeout: 240000 });
  if (res.status !== 0) return { text: `(harness failed: ${res.status})`, ok: false };
  const lines = (res.stdout ?? '').split('\n').filter((l) => l.startsWith('   ->') || !l.startsWith('['));
  const text = ((res.stdout ?? '').split('\n').find((l) => l.startsWith('   ->')) ?? '').replace(/^\s*->\s*/, '');
  return { text: text.trim(), ok: true };
}

const rows = [];
for (const lang of ['de', 'vi']) {
  const byId = (arm) => new Map(results.arms[`${arm}:${lang}`].clips.map((c) => [c.id, c]));
  const t1 = byId('tinyasr-beam1');
  const challenger = byId(ARMS_PER_LANG[lang][1]);
  const pool = corpus.clips.filter((c) => c.lang === lang && c.set !== 'de-frag');
  const picks = PICK?.[lang] ?? [
    pool[2]?.id, pool[6]?.id, // read-speech samples
    ...pool.filter((c) => c.set === 'de-podcast').slice(0, 2).map((c) => c.id),
  ];
  for (const id of picks.filter(Boolean)) {
    const clip = corpus.clips.find((c) => c.id === id);
    const row = { id: id, lang, reference: clip.reference.slice(0, 200), inputs: {} };
    for (const [label, src] of [
      ['asr-reference', clip.reference],
      ['tinyasr-beam1', t1.get(id)?.hypText ?? ''],
      [ARMS_PER_LANG[lang][1], challenger.get(id)?.hypText ?? ''],
    ]) {
      const out = translate(lang, src.replace(/\n+/g, ' '));
      row.inputs[label] = { asrText: src.slice(0, 200), translation: out.text.slice(0, 300) };
    }
    rows.push(row);
    console.log(`\n### ${id} (${lang})`);
    console.log('  SRC :', row.reference);
    for (const [label, v] of Object.entries(row.inputs)) console.log(`  ${label}: ${v.translation}`);
  }
}
writeFileSync(join(HERE, 'downstream.json'), JSON.stringify({ harness: 'harness_v6_prod (de->vi) / harness_v5_fewshot (vi->de), Qwen3-1.7B-Q4, temp 0.1', rows }, null, 2) + '\n');
console.log('\ndownstream.json written');
