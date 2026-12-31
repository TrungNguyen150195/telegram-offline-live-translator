#!/usr/bin/env node
/**
 * fetch-models.mjs — download the real WASM engines + model packs for local
 * development (issue #2 "real engine integration").
 *
 * Everything downloaded here is git-ignored (never committed):
 *   1. WASM runtimes -> public/wasm/
 *      - tinyasr.wasm (+ relaxed variant), pinned commit of dkaraush/tinyasr
 *      - bergamot-translator worker glue JS + WASM (npm @browsermt/bergamot-translator)
 *   2. TinyASR language packs (HuggingFace: TelegramMessenger/TinyASR):
 *        tinyasr-de -> fr-de.tzf.gz   (German ships in the fr-de model)
 *        tinyasr-en -> en-ru-uk.tzf.gz (English is served by en-ru-uk, as in
 *                                      the official tinyasr web demo)
 *        tinyasr-vi -> vi.tzf.gz
 *      each ASR pack also embeds the Silero VAD onnx (required by tinyasr_load)
 *   3. Bergamot MT models from Mozilla's model registry ("Release" intgemm
 *      builds, the same models Firefox ships): de-en, en-de, en-vi, vi-en.
 *   4. Piper neural TTS (issue #9):
 *      - runtime ASSETS -> public/wasm/piper/ (from the npm package
 *        piper-tts-web): piper_phonemize.{wasm,data} + ort wasm binaries.
 *        The JS engine bundle is NOT copied — it is imported and bundled at
 *        build time (its dist file cannot be loaded standalone by a browser).
 *      - voice packs (HuggingFace rhasspy/piper-voices, official repo ONLY):
 *        issue #20 max-quality lineup, exactly 1 female + 1 male per language:
 *          tts-vi   vi_VN-vais1000-medium  (F, medium — max available tier)
 *          tts-de   de_DE-thorsten-high    (M, was medium — issue #20)
 *          tts-en   en_US-lessac-high      (F, replaces amy-medium — issue #20;
 *                                           amy has no high tier upstream)
 *          tts-vi-2 vi_VN-25hours_single-low (M, max available vi male tier)
 *          tts-de-2 de_DE-eva_k-x_low      (F — see TODO below: no medium tier
 *                                           exists in the official repo)
 *          tts-en-2 en_US-ryan-high        (M, was medium — issue #20)
 *        each .onnx (~63 MB low/medium, ~114–121 MB high) + .onnx.json config
 *        in one BTPK container.
 *      TTS packs are OPTIONAL (never required to start a session, AC-NTTS-5).
 *
 * Each pack is packed into ONE .pack container (BTPK format, mirrored from
 * src/models/packArchive.ts) so the existing single-blob ModelStore pipeline
 * (checksum on install AND on load, atomic install) keeps working unchanged.
 * Containers land in models-local/ and public/models/ (both git-ignored), and
 * a dev-only public/models/manifest.local.json is written with REAL sha256
 * checksums + same-origin relative URLs. The app prefers that manifest when
 * present; the committed manifest.json keeps its placeholder checksums until
 * real artifacts ship on GitHub Releases.
 *
 * Usage: npm run fetch:models   (approx. 260 MB download, needed once)
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, copyFileSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_DIR = join(ROOT, 'models-local');
const PUBLIC_MODELS = join(ROOT, 'public', 'models');
const WASM_DIR = join(ROOT, 'public', 'wasm');

// Pinned tinyasr web build (the .wasm lives in web/ of github.com/dkaraush/tinyasr).
// Override with TINYASR_REF=<commit-sha> to try another build.
const TINYASR_REF = process.env.TINYASR_REF || 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84';
const TINYASR_RAW = `https://raw.githubusercontent.com/dkaraush/tinyasr/${TINYASR_REF}`;
const HF_BASE = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models';
const MOZ_REGISTRY_URL =
  'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/db/models.json';

// tinyasr ships multi-language packs; map our app language -> upstream file.
const ASR_PACKS = [
  { id: 'tinyasr-de', file: 'fr-de.tzf.gz', langs: ['de'] },
  { id: 'tinyasr-en', file: 'en-ru-uk.tzf.gz', langs: ['en'] },
  { id: 'tinyasr-vi', file: 'vi.tzf.gz', langs: ['vi'] },
];
const MT_DIRECTIONS = ['de-en', 'en-de', 'en-vi', 'vi-en'];

// Piper neural TTS voices (issues #9/#14/#20) — HuggingFace rhasspy/piper-voices.
// Vietnamese EXISTS (vi_VN/vais1000 medium) — verified before implementing.
// Issue #14: one SECONDARY variant per language (tts-<lang>-2) so the
// per-speaker voice mapping (issue #11) can assign audibly DIFFERENT
// characters — chosen for maximum contrast with the base voice:
//   vi: 25hours_single (male) vs vais1000 (female)
//   de: eva_k (female) vs thorsten (male)
//   en: ryan (male) vs lessac (female — replaces amy in issue #20)
// Issue #20 raised every voice to its highest tier available in the OFFICIAL
// rhasspy/piper-voices repo (high where it exists; eva_k only ships x_low
// upstream and vi 25hours_single only ships low — kept unchanged).
// The base + variant pairs are consent-gated per pack (issue #10 policy);
// variant packs are OPTIONAL — speech works without them via the fallback.
const HF_PIPER_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main';
const TTS_VOICES = [
  { id: 'tts-vi', path: 'vi/vi_VN/vais1000/medium', model: 'vi_VN-vais1000-medium', langs: ['vi'] },
  { id: 'tts-de', path: 'de/de_DE/thorsten/high', model: 'de_DE-thorsten-high', langs: ['de'] },
  { id: 'tts-en', path: 'en/en_US/lessac/high', model: 'en_US-lessac-high', langs: ['en'] },
  { id: 'tts-vi-2', path: 'vi/vi_VN/25hours_single/low', model: 'vi_VN-25hours_single-low', langs: ['vi'] },
  // TODO(issue #20): the approved lineup says eva_k-medium, but the official
  // rhasspy/piper-voices repo ships ONLY x_low for eva_k (verified 2024 via the
  // HF repo tree API). Kept at x_low until the user approves either keeping
  // x_low or switching the de female voice to the only official medium-tier
  // female alternative (kerstin-medium). Do not point this at a third-party
  // repo — that is rejected by policy.
  { id: 'tts-de-2', path: 'de/de_DE/eva_k/x_low', model: 'de_DE-eva_k-x_low', langs: ['de'] },
  { id: 'tts-en-2', path: 'en/en_US/ryan/high', model: 'en_US-ryan-high', langs: ['en'] },
];

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function checkSize(buf, min, label) {
  if (buf.length < min) throw new Error(`${label}: ${buf.length} bytes is suspiciously small (min ${min})`);
}

// BTPK container writer — mirror of src/models/packArchive.ts (keep in sync).
function packFiles(files) {
  const header = Buffer.from(
    JSON.stringify({ files: files.map((f) => ({ name: f.name, size: f.bytes.length })) }),
  );
  const total = 9 + header.length + files.reduce((n, f) => n + f.bytes.length, 0);
  const out = Buffer.alloc(total);
  out.write('BTPK', 0, 'ascii');
  out[4] = 1; // version
  out.writeUInt32LE(header.length, 5);
  header.copy(out, 9);
  let offset = 9 + header.length;
  for (const f of files) {
    f.bytes.copy(out, offset);
    offset += f.bytes.length;
  }
  return out;
}

function writePack(packId, kind, langs, container, packs) {
  const file = `${packId}.pack`;
  writeFileSync(join(LOCAL_DIR, file), container);
  copyFileSync(join(LOCAL_DIR, file), join(PUBLIC_MODELS, file));
  const sha = sha256(container);
  packs.push({ id: packId, kind, langs, url: `models/${file}`, sha256: sha, bytes: container.length });
  console.log(`  ok ${file}  ${(container.length / 1e6).toFixed(1)} MB  sha256=${sha}`);
}

async function main() {
  mkdirSync(LOCAL_DIR, { recursive: true });
  mkdirSync(WASM_DIR, { recursive: true });
  mkdirSync(PUBLIC_MODELS, { recursive: true });
  const packs = [];

  // 1. WASM runtimes ---------------------------------------------------------
  console.log(`[1/4] WASM runtimes (tinyasr @ ${TINYASR_REF.slice(0, 9)}, bergamot from npm)`);
  for (const name of ['tinyasr.wasm', 'tinyasr-relaxed.wasm']) {
    const buf = await download(`${TINYASR_RAW}/web/${name}`);
    checkSize(buf, 500_000, name);
    writeFileSync(join(WASM_DIR, name), buf);
    console.log(`  ok ${name} (${(buf.length / 1e6).toFixed(1)} MB)`);
  }
  {
    const require = createRequire(import.meta.url);
    const pkgDir = dirname(require.resolve('@browsermt/bergamot-translator/package.json'));
    for (const name of ['bergamot-translator-worker.js', 'bergamot-translator-worker.wasm']) {
      const buf = readFileSync(join(pkgDir, 'worker', name));
      checkSize(buf, name.endsWith('.wasm') ? 1_000_000 : 10_000, name);
      writeFileSync(join(WASM_DIR, name), buf);
      console.log(`  ok ${name} (${(buf.length / 1e6).toFixed(1)} MB) from npm package`);
    }
  }

  // 2. TinyASR packs ---------------------------------------------------------
  console.log('[2/4] TinyASR language packs (HuggingFace: TelegramMessenger/TinyASR)');
  const vadBuf = await download(`${HF_BASE}/silero_vad.onnx.gz`);
  checkSize(vadBuf, 500_000, 'silero_vad.onnx.gz');
  for (const pack of ASR_PACKS) {
    const model = await download(`${HF_BASE}/${pack.file}`);
    checkSize(model, 20_000_000, pack.file);
    const container = packFiles([
      { name: 'model.tzf.gz', bytes: model },
      { name: 'vad.onnx.gz', bytes: vadBuf },
    ]);
    writePack(pack.id, 'asr', pack.langs, container, packs);
  }

  // 3. Bergamot MT models ----------------------------------------------------
  console.log('[3/4] Bergamot MT models (Mozilla model registry, Release builds)');
  const registry = JSON.parse((await download(MOZ_REGISTRY_URL)).toString('utf8'));
  const mozBase = registry.baseUrl;
  if (!mozBase) throw new Error('registry JSON has no baseUrl');
  for (const dir of MT_DIRECTIONS) {
    const entries = (registry.models[dir] || []).filter((m) => m.releaseStatus === 'Release');
    if (entries.length === 0) throw new Error(`no Release model for ${dir} in the Mozilla registry`);
    entries.sort((a, b) => (a.architecture === 'base-memory' ? 0 : 1) - (b.architecture === 'base-memory' ? 0 : 1));
    const entry = entries[0];
    const files = {};
    for (const [part, key] of [
      ['model', 'model'],
      ['lex', 'lexicalShortlist'],
      ['vocab', 'vocab'],
    ]) {
      const f = entry.files[key];
      if (!f) throw new Error(`registry entry ${dir} lacks '${key}'`);
      let buf = await download(`${mozBase}/${f.path}`);
      if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
      if (f.uncompressedHash) {
        const actual = sha256(buf);
        if (actual !== f.uncompressedHash) {
          throw new Error(`${dir}/${part}: sha256 mismatch (registry ${f.uncompressedHash}, got ${actual})`);
        }
      }
      files[part] = buf;
    }
    checkSize(files.model, 5_000_000, `${dir} model`);
    checkSize(files.lex, 500_000, `${dir} shortlist`);
    checkSize(files.vocab, 100_000, `${dir} vocab`);
    const container = packFiles([
      { name: 'model.bin', bytes: files.model },
      { name: 'lex.bin', bytes: files.lex },
      { name: 'vocab.spm', bytes: files.vocab },
    ]);
    writePack(`bergamot-${dir}`, 'mt', [dir.slice(0, 2), dir.slice(3)], container, packs);
  }

  // 3b. Piper neural TTS runtime (npm package piper-tts-web, issue #9) ------
  // NOTE: only the WASM/data ASSETS are copied. The piper-tts-web JS engine
  // bundle is IMPORTED AND BUNDLED at build time (neural.worker.ts) — its
  // dist file is a bundler-targeted build (bare @huggingface/transformers
  // import) that a browser can never load standalone from /wasm/piper/.
  console.log('[3b/4] Piper neural TTS runtime assets (npm package piper-tts-web)');
  {
    const require = createRequire(import.meta.url);
    let pkgDir;
    try {
      pkgDir = dirname(require.resolve('piper-tts-web/package.json'));
    } catch {
      throw new Error('piper-tts-web is not installed — run `npm install` first (it is a declared dependency)');
    }
    mkdirSync(join(WASM_DIR, 'piper', 'onnx'), { recursive: true });
    const copies = [
      // piper-phonemize WASM + espeak-ng-data payload
      ['dist/piper/piper_phonemize.wasm', join('piper', 'piper_phonemize.wasm'), 100_000],
      ['dist/piper/piper_phonemize.data', join('piper', 'piper_phonemize.data'), 1_000_000],
      // onnxruntime-web wasm binaries (basePath wasm/piper/onnx/)
      ['dist/onnx/ort-wasm-simd-threaded.wasm', join('piper', 'onnx', 'ort-wasm-simd-threaded.wasm'), 1_000_000],
      [
        'dist/onnx/ort-wasm-simd-threaded.jsep.wasm',
        join('piper', 'onnx', 'ort-wasm-simd-threaded.jsep.wasm'),
        1_000_000,
      ],
    ];
    for (const [rel, dest, min] of copies) {
      const buf = readFileSync(join(pkgDir, rel));
      checkSize(buf, min, rel);
      writeFileSync(join(WASM_DIR, dest), buf);
      console.log(`  ok ${dest} (${(buf.length / 1e6).toFixed(1)} MB)`);
    }
  }

  // 3c. Piper neural voice packs (HuggingFace rhasspy/piper-voices) ---------
  console.log('[3c/4] Piper neural voice packs (HuggingFace: rhasspy/piper-voices)');
  for (const voice of TTS_VOICES) {
    const model = await download(`${HF_PIPER_BASE}/${voice.path}/${voice.model}.onnx`);
    checkSize(model, 20_000_000, `${voice.id} onnx`);
    const config = await download(`${HF_PIPER_BASE}/${voice.path}/${voice.model}.onnx.json`);
    checkSize(config, 1_000, `${voice.id} config`);
    const container = packFiles([
      { name: 'voice.onnx', bytes: model },
      { name: 'voice.onnx.json', bytes: config },
    ]);
    writePack(voice.id, 'tts', voice.langs, container, packs);
  }

  // 4. Local manifest + checksum report -------------------------------------
  console.log('[4/4] writing manifest.local.json + checksum report');
  const manifest = packs.map((p) => ({
    id: p.id,
    kind: p.kind,
    langs: p.langs,
    url: p.url,
    sha256: p.sha256,
    bytes: p.bytes,
  }));
  const manifestPath = join(PUBLIC_MODELS, 'manifest.local.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(LOCAL_DIR, 'manifest.local.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(
    join(LOCAL_DIR, 'CHECKSUMS.txt'),
    packs.map((p) => `${p.sha256}  ${p.id}.pack  (${p.bytes} bytes)`).join('\n') + '\n',
  );

  console.log('\nReal sha256 checksums (fill these into the committed public/models/manifest.json');
  console.log('once the artifacts ship on GitHub Releases):');
  for (const p of packs) {
    console.log(`  ${p.sha256}  ${p.id}.pack (${(p.bytes / 1e6).toFixed(1)} MB)`);
  }
  console.log(`\nWrote ${packs.length} packs and ${manifestPath}`);
  console.log('Next: npm run dev, open the app, press Start — the badge should flip to "engine: real".');
}

main().catch((err) => {
  console.error(`fetch:models failed: ${err.message}`);
  process.exit(1);
});
