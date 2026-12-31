#!/usr/bin/env node
/**
 * build-voice-audition.mjs — issue #22 PHASE 1: local audition kit (DEV-ONLY).
 *
 * Downloads the two approved third-party candidate voices from HuggingFace,
 * extracts the CURRENT production voice (vi_VN-25hours_single-low) from the
 * already-fetched tts-vi-2 BTPK pack, and synthesizes the ONE fixed phrase set
 * (tests/fixtures/audition-vi-phrases.txt) with all four voices so the user can
 * A/B audition and pick a winner (AC-22.1 .. AC-22.4).
 * Phase 2 integration is NOT part of this script; NO src/ changes.
 *
 * Runtime: the piper-tts Python CLI (pip package `piper-tts`) — same VITS/piper
 * weights the app runs in-browser via piper-tts-web. If no piper CLI is found,
 * a dedicated venv is created at models-local/audition-piper-venv and
 * piper-tts is pip-installed there automatically.
 *
 * Everything this script writes is GIT-IGNORED:
 *   models-local/audition-models/       candidate + baseline ONNX models
 *   models-local/audition-piper-venv/   piper-tts runtime (created on demand)
 *   audition/                           WAV samples + manifest.json + README.md
 *
 * Usage:
 *   node scripts/build-voice-audition.mjs
 *   (needs network on first run; ~205 MB of model downloads)
 *   PIPER_PYTHON=/path/to/python  use an existing piper-tts installation
 */

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_DIR = join(ROOT, 'models-local', 'audition-models');
const VENV_DIR = join(ROOT, 'models-local', 'audition-piper-venv');
const OUT_DIR = join(ROOT, 'audition');
const FIXTURE = join(ROOT, 'tests', 'fixtures', 'audition-vi-phrases.txt');

const HF = 'https://huggingface.co';

// ---------------------------------------------------------------------------
// Candidates + baseline. rev = HuggingFace commit the files were verified at.
// ---------------------------------------------------------------------------
const VOICES = [
  {
    key: 'quanghuy',
    section: 'A',
    label: 'Candidate A — VPBank multi-speaker VITS, MALE speaker "Quang Huy" (Northern)',
    repo: 'CakeByVPBank/piper-pgl-v4-vi_VN-version39_epoch39',
    repoNote: 'requested as CakeByVPBank/piper-v3-vietnamese-5speakers (HF redirects to this repo)',
    rev: '8ea50134bea762f6a1faac671e1a33c41871289c',
    files: [
      { remote: 'vi_VN-csa-voice-piper-v3-medium.onnx', expectedBytes: 77100991 },
      { remote: 'vi_VN-csa-voice-piper-v3-medium.onnx.json', expectedBytes: 4917 },
    ],
    // speaker_id_map is {"0":0 .. "4":4}; the model card's sample
    // samples/speaker_2_quang_huy.wav identifies speaker 2 as "Quang Huy" (malenorth-01).
    speaker: 2,
    speakerName: 'Quang Huy (malenorth-01)',
    license: 'MIT (per model card)',
    approxSize: '~73.5 MB (77,100,991 bytes onnx)',
    tradeOff:
      'Best data/prosody (257 h verified training data, 5 speakers incl. 52,457 clips for Quang Huy); integration needs multi-speaker pack support (per-pack speaker_id + worker plumbing).',
  },
  {
    key: 'diemdam',
    section: 'B',
    label: 'Candidate B — vnhellboy single-speaker male "Diemdam" (Northern, calm/mellow)',
    repo: 'vnhellboy/vietnamese-piper-voices',
    rev: 'df2a53e0b5c8039d17e642cc8d80fa03d59374b7',
    files: [
      { remote: 'vits-piper-vi_VN-diemdam-medium/vi_VN-diemdam-medium.onnx', local: 'vi_VN-diemdam-medium.onnx', expectedBytes: 63516182 },
      { remote: 'vits-piper-vi_VN-diemdam-medium/vi_VN-diemdam-medium.onnx.json', local: 'vi_VN-diemdam-medium.onnx.json', expectedBytes: 5033 },
      { remote: 'vits-piper-vi_VN-diemdam-medium/tokens.txt', local: 'vi_VN-diemdam-medium.tokens.txt', expectedBytes: 968 },
    ],
    speaker: null,
    speakerName: 'single speaker (synthetic, no real person)',
    license:
      '"other" — NOT clearly permissive: warm-start lineage includes en_US-lessac-medium (Blizzard 2013, research-use-only) per the model card; VAIS-1000 ancestry is CC BY 4.0. Flagged unclear.',
    approxSize: '~60.6 MB (63,516,182 bytes onnx)',
    tradeOff:
      'Drop-in single-speaker replacement for tts-vi-2 (same pack shape); trained on only ~5k synthetic (VoxCPM2) sentences — tone-flatness risk is exactly what this audition tests.',
  },
  {
    key: 'tramvang',
    section: 'B',
    label: 'Candidate B — vnhellboy single-speaker male "Tramvang" (Northern, deep/resonant storyteller)',
    repo: 'vnhellboy/vietnamese-piper-voices',
    rev: 'df2a53e0b5c8039d17e642cc8d80fa03d59374b7',
    files: [
      { remote: 'vits-piper-vi_VN-tramvang-medium/vi_VN-tramvang-medium.onnx', local: 'vi_VN-tramvang-medium.onnx', expectedBytes: 63516182 },
      { remote: 'vits-piper-vi_VN-tramvang-medium/vi_VN-tramvang-medium.onnx.json', local: 'vi_VN-tramvang-medium.onnx.json', expectedBytes: 5033 },
      { remote: 'vits-piper-vi_VN-tramvang-medium/tokens.txt', local: 'vi_VN-tramvang-medium.tokens.txt', expectedBytes: 968 },
    ],
    speaker: null,
    speakerName: 'single speaker (synthetic, no real person)',
    license: 'same as diemdam ("other" — flagged unclear, see above)',
    approxSize: '~60.6 MB (63,516,182 bytes onnx)',
    tradeOff: 'Drop-in single-speaker replacement for tts-vi-2; ~5k synthetic sentences — tone-flatness risk.',
  },
  {
    key: '25hours',
    section: 'CURRENT',
    label: 'CURRENT baseline — rhasspy vi_VN-25hours_single-low (what ships today as tts-vi-2)',
    baseline: true,
    packId: 'tts-vi-2',
    localFiles: [
      { local: 'vi_VN-25hours_single-low.onnx' },
      { local: 'vi_VN-25hours_single-low.onnx.json' },
    ],
    fallbackRepo: 'rhasspy/piper-voices',
    fallbackFiles: [
      { remote: 'vi/vi_VN/25hours_single/low/vi_VN-25hours_single-low.onnx' },
      { remote: 'vi/vi_VN/25hours_single/low/vi_VN-25hours_single-low.onnx.json' },
    ],
    speaker: null,
    speakerName: 'single speaker (male)',
    license: 'not clearly documented per-voice in rhasspy/piper-voices — already shipped baseline, listed for reference only',
    approxSize: '~63 MB pack',
    tradeOff: 'Baseline the user rejected for quality in de->vi live translation (issue #22).',
  },
];

const log = (...a) => console.log('[audition]', ...a);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------------------
// BTPK pack reader — mirror of src/models/packArchive.ts (read side only).
// ---------------------------------------------------------------------------
function unpackPack(packPath) {
  const buf = readFileSync(packPath);
  if (buf.readUInt32BE(0) !== 0x4254504b) throw new Error(`${packPath}: not a BTPK container`);
  const headerLen = buf.readUInt32LE(5);
  const header = JSON.parse(buf.subarray(9, 9 + headerLen).toString('utf8'));
  const out = {};
  let offset = 9 + headerLen;
  for (const f of header.files) {
    out[f.name] = buf.subarray(offset, offset + f.size);
    offset += f.size;
  }
  return out;
}

// ---------------------------------------------------------------------------
// HuggingFace downloads (with 404 -> repo-tree fallback resolution, edge case 7)
// ---------------------------------------------------------------------------
async function fetchTree(repo) {
  const res = await fetch(`${HF}/api/models/${repo}/tree/main?recursive=true`);
  if (!res.ok) throw new Error(`HF tree API ${res.status} for ${repo}`);
  return res.json();
}

async function downloadModelFile(repo, remote, expectedBytes, localPath) {
  const url = `${HF}/${repo}/resolve/main/${remote}`;
  if (existsSync(localPath)) {
    const buf = readFileSync(localPath);
    if (!expectedBytes || buf.length === expectedBytes) {
      log(`  cached: ${localPath} (${buf.length} bytes)`);
      return { bytes: buf.length, resolvedPath: remote };
    }
    log(`  cached file has wrong size (${buf.length}), re-downloading`);
  }
  let realRemote = remote;
  let res = await fetch(url);
  if (res.status === 404) {
    log(`  404 for ${remote} — resolving real path from ${repo} tree`);
    const tree = await fetchTree(repo);
    const base = remote.split('/').pop();
    const hit = tree.find((f) => f.path.endsWith(base) && f.type === 'file');
    if (!hit) throw new Error(`No file ending in "${base}" found in ${repo} — candidate cannot be built`);
    realRemote = hit.path;
    res = await fetch(`${HF}/${repo}/resolve/main/${realRemote}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (expectedBytes && buf.length !== expectedBytes) {
    throw new Error(`${remote}: got ${buf.length} bytes, expected ${expectedBytes}`);
  }
  writeFileSync(localPath, buf);
  log(`  downloaded: ${localPath} (${buf.length} bytes)${realRemote !== remote ? ` [resolved: ${realRemote}]` : ''}`);
  return { bytes: buf.length, resolvedPath: realRemote };
}

async function fetchModelDir(voice) {
  const d = join(MODEL_DIR, voice.key);
  mkdirSync(d, { recursive: true });
  const info = { files: {} };
  if (voice.baseline) {
    // Prefer the exact deployed bytes from the local pack (offline, no drift).
    const packPath = join(ROOT, 'models-local', `${voice.packId}.pack`);
    if (existsSync(packPath)) {
      const files = unpackPack(packPath);
      for (const lf of voice.localFiles) {
        const ext = lf.local.endsWith('.onnx.json') ? '.onnx.json' : '.onnx';
        // Pack entries are voice.onnx / voice.onnx.json (see fetch-models.mjs).
        const key = Object.keys(files).find((k) => k === lf.local || k === `voice${ext}`);
        if (!key) throw new Error(`${voice.packId}.pack does not contain a ${ext} entry`);
        writeFileSync(join(d, lf.local), files[key]);
        info.files[lf.local] = { bytes: files[key].length, source: `${voice.packId}.pack` };
        log(`  extracted ${lf.local} (${files[key].length} bytes) from ${voice.packId}.pack`);
      }
      info.source = `unpacked from models-local/${voice.packId}.pack`;
      return { dir: d, info };
    }
    log(`  ${voice.packId}.pack not found — falling back to HuggingFace download`);
    for (const lf of voice.fallbackFiles) {
      const local = lf.remote.split('/').pop();
      const r = await downloadModelFile(voice.fallbackRepo, lf.remote, null, join(d, local));
      info.files[local] = { bytes: r.bytes, resolvedPath: r.resolvedPath, source: 'huggingface' };
    }
    info.source = `downloaded from ${voice.fallbackRepo}`;
    return { dir: d, info };
  }
  for (const f of voice.files) {
    const local = f.local || f.remote.split('/').pop();
    const r = await downloadModelFile(voice.repo, f.remote, f.expectedBytes, join(d, local));
    info.files[local] = { bytes: r.bytes, resolvedPath: r.resolvedPath };
  }
  info.source = `downloaded from ${voice.repo} @ ${voice.rev}`;
  return { dir: d, info };
}

// ---------------------------------------------------------------------------
// piper-tts CLI discovery / venv bootstrap
// ---------------------------------------------------------------------------
function piperWorks(pythonCmd) {
  const r = spawnSync(pythonCmd, ['-m', 'piper', '-V'], { encoding: 'utf8', timeout: 60000 });
  return r.status === 0;
}

function ensurePiper() {
  const candidates = [];
  if (process.env.PIPER_PYTHON) candidates.push(process.env.PIPER_PYTHON);
  const venvPy = join(VENV_DIR, process.platform === 'win32' ? 'Scripts' : 'bin', 'python');
  if (existsSync(venvPy)) candidates.push(venvPy);
  candidates.push('python3.13', 'python3.12', 'python3.11', 'python3', 'python');
  for (const py of candidates) {
    if (piperWorks(py)) {
      log(`using piper CLI via: ${py}`);
      return py;
    }
  }
  log('no piper-tts installation found — creating a dedicated venv (pip install piper-tts)');
  const base = ['python3.13', 'python3.12', 'python3.11', 'python3', 'python'].find(
    (py) => spawnSync(py, ['--version'], { encoding: 'utf8' }).status === 0,
  );
  if (!base) throw new Error('python3 not found — install Python 3.9+ first');
  execFileSync(base, ['-m', 'venv', VENV_DIR], { stdio: 'inherit' });
  execFileSync(venvPy, ['-m', 'pip', 'install', '--upgrade', 'pip'], { stdio: 'inherit' });
  execFileSync(venvPy, ['-m', 'pip', 'install', 'piper-tts'], { stdio: 'inherit' });
  if (!piperWorks(venvPy)) throw new Error(`piper-tts install into ${VENV_DIR} failed`);
  log(`piper-tts installed in ${VENV_DIR}`);
  return venvPy;
}

function synthesize(piperPy, modelPath, configPath, speaker, text, outPath) {
  const args = ['-m', 'piper', '-m', modelPath, '-c', configPath, '-f', outPath];
  if (speaker !== null && speaker !== undefined) args.push('-s', String(speaker));
  const r = spawnSync(piperPy, args, { input: text, encoding: 'utf8', timeout: 300000 });
  if (r.status !== 0) {
    throw new Error(`piper failed for ${outPath}:\n${r.stderr}`);
  }
}

// ---------------------------------------------------------------------------
// Fixture parsing (AC-22.1)
// ---------------------------------------------------------------------------
function loadPhrases() {
  const lines = readFileSync(FIXTURE, 'utf8').split(/\r?\n/);
  const phrases = [];
  let section = 'unsectioned';
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('#')) {
      const m = t.match(/^#\s*Section\s*\d+\s*—\s*(.+)$/i);
      if (m) section = m[1].split('(')[0].trim();
      continue;
    }
    const tabIndex = t.indexOf('\t');
    if (tabIndex < 0) throw new Error(`Fixture line is not <slug>\\t<text>: "${t}"`);
    const slug = t.slice(0, tabIndex);
    const text = t.slice(tabIndex + 1).trim();
    if (!slug || !text) throw new Error(`Fixture line is not <slug>\\t<text>: "${t}"`);
    phrases.push({ slug, text, section });
  }
  if (phrases.length < 10) throw new Error(`Fixture looks truncated (${phrases.length} phrases)`);
  return phrases;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  mkdirSync(MODEL_DIR, { recursive: true });
  mkdirSync(OUT_DIR, { recursive: true });
  const phrases = loadPhrases();
  log(`fixture: ${phrases.length} phrases from ${FIXTURE}`);

  const piperPy = ensurePiper();

  const manifest = {
    issue: '#22 Phase 1 — local audition samples (LOCAL ONLY, never committed)',
    generatedAt: new Date().toISOString(),
    fixture: 'tests/fixtures/audition-vi-phrases.txt',
    phraseCount: phrases.length,
    piperRuntime: 'piper-tts (Python) — candidate synthesis is CPU-identical to the app in-browser path',
    voices: {},
    samples: [],
  };

  for (const voice of VOICES) {
    log(`voice ${voice.key}: ${voice.label}`);
    let modelInfo;
    try {
      modelInfo = await fetchModelDir(voice);
    } catch (err) {
      // Edge case 7: one candidate failing must not block the others.
      log(`  !! FAILED to fetch ${voice.key}: ${err.message}`);
      manifest.voices[voice.key] = { label: voice.label, error: err.message };
      continue;
    }
    const dir = modelInfo.dir;
    const files = Object.fromEntries(
      Object.entries(modelInfo.info.files).map(([local, meta]) => [
        local,
        { ...meta, sha256: sha256(readFileSync(join(dir, local))) },
      ]),
    );
    const onnxName = Object.keys(files).find((f) => f.endsWith('.onnx'));
    const cfgName = Object.keys(files).find((f) => f.endsWith('.onnx.json'));
    if (!onnxName || !cfgName) {
      log(`  !! ${voice.key}: missing onnx/config after fetch — skipped`);
      manifest.voices[voice.key] = { label: voice.label, error: 'missing onnx/config' };
      continue;
    }
    const cfg = JSON.parse(readFileSync(join(dir, cfgName), 'utf8'));
    let speaker = voice.speaker;
    if (voice.speaker !== null && voice.speaker !== undefined) {
      const map = cfg.speaker_id_map || {};
      const ids = Object.values(map);
      if (cfg.num_speakers <= voice.speaker || (ids.length && !ids.includes(voice.speaker))) {
        throw new Error(`${voice.key}: speaker ${voice.speaker} not valid for speaker_id_map ${JSON.stringify(map)}`);
      }
    }
    let count = 0;
    for (const { slug, text } of phrases) {
      const file = `${voice.key}-${slug}.wav`;
      synthesize(piperPy, join(dir, onnxName), join(dir, cfgName), speaker, text, join(OUT_DIR, file));
      manifest.samples.push({ file, voice: voice.key, slug, phrase: text });
      count++;
    }
    manifest.voices[voice.key] = {
      label: voice.label,
      section: voice.section,
      source: modelInfo.info.source,
      repo: voice.repo || voice.fallbackRepo,
      repoNote: voice.repoNote,
      rev: voice.rev,
      speaker: speaker ?? null,
      speakerName: voice.speakerName,
      sampleRate: cfg.audio?.sample_rate,
      numSpeakers: cfg.num_speakers,
      license: voice.license,
      approxSize: voice.approxSize,
      tradeOff: voice.tradeOff,
      files,
    };
    log(`  done: ${count} WAVs`);
  }

  const ok = Object.keys(manifest.voices).filter((k) => !manifest.voices[k].error);
  if (ok.length === 0) throw new Error('ALL candidates failed — no samples produced');
  writeFileSync(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeReadme(manifest);
  log(`wrote ${manifest.samples.length} WAVs + manifest.json + README.md to ${OUT_DIR}`);
}

function writeReadme(manifest) {
  const v = manifest.voices;
  const lines = [];
  lines.push('# Vietnamese TTS audition kit — issue #22 Phase 1');
  lines.push('');
  lines.push('Local-only folder (git-ignored). Regenerate with `node scripts/build-voice-audition.mjs`.');
  lines.push(`Generated: ${manifest.generatedAt}. Phrase set: \`${manifest.fixture}\` (${manifest.phraseCount} phrases, identical for every voice).`);
  lines.push('');
  lines.push('## Voices');
  lines.push('');
  lines.push('| Files prefix | Voice | Source repo | Speaker | Model size | License | Known trade-off |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const [key, voice] of Object.entries(v)) {
    if (voice.error) {
      lines.push(`| \`${key}-*\` | ${voice.label} | — | — | — | — | **BUILD FAILED: ${voice.error}** |`);
      continue;
    }
    lines.push(
      `| \`${key}-*\` | ${voice.label} | [${voice.repo}](https://huggingface.co/${voice.repo}) | ${voice.speakerName} | ${voice.approxSize} | ${voice.license} | ${voice.tradeOff} |`,
    );
  }
  lines.push('');
  lines.push('**License flags:** Candidate B (vnhellboy) is tagged `license: other` — the model card itself warns');
  lines.push('its warm-start lineage includes `en_US-lessac-medium` (Blizzard 2013, research-use-only). Treat as UNCLEAR:');
  lines.push('per AC-22.8, integration STOPS and goes back to the coordinator unless terms are resolved.');
  lines.push('Candidate A (VPBank) declares MIT on its model card. Current baseline (rhasspy 25hours_single-low)');
  lines.push('has no clearly documented per-voice license; it is the already-shipped pack, listed for reference.');
  lines.push('');
  lines.push('## Sample index (file -> phrase)');
  lines.push('');
  for (const s of manifest.samples) {
    lines.push(`- \`${s.file}\` — **${s.voice}**: ${s.phrase}`);
  }
  lines.push('');
  lines.push('Per-voice model files, sha256 checksums and resolved HF paths: see `manifest.json`.');
  writeFileSync(join(OUT_DIR, 'README.md'), lines.join('\n') + '\n');
}

main().catch((err) => {
  console.error('[audition] FATAL:', err.message);
  process.exit(1);
});
