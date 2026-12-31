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
 *      - voice packs (issue #9; issue #20 de/en lineup; issue #22 vi):
 *        de/en from HuggingFace rhasspy/piper-voices (official repo ONLY),
 *        issue #20 max-quality lineup, exactly 1 female + 1 male per language:
 *          tts-de   de_DE-thorsten-high    (M, was medium — issue #20)
 *          tts-en   en_US-lessac-high      (F, replaces amy-medium — issue #20;
 *                                           amy has no high tier upstream)
 *          tts-de-2 de_DE-kerstin-medium   (F — issue #20: eva_k has no
 *                                           medium tier in the official repo,
 *                                           so the de female voice switched to
 *                                           kerstin, the user-chosen official
 *                                           female medium voice)
 *          tts-en-2 en_US-ryan-high        (M, was medium — issue #20)
 *        each .onnx (~114–121 MB high, ~63 MB medium) + .onnx.json config in
 *        one BTPK container.
 *        vi (issue #22, audition winner, MIT): ONE multi-speaker VPBank VITS
 *        model packed twice with per-pack speakerId pins
 *        (tts-vi -> speaker 0 "Ngọc Lan", tts-vi-2 -> speaker 2 "Quang Huy"),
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

// Piper neural TTS voices — issues #9/#14/#20/#22.
// Issue #14: one SECONDARY variant per language (tts-<lang>-2) so the
// per-speaker voice mapping (issue #11) can assign audibly DIFFERENT
// characters — chosen for maximum contrast with the base voice:
//   de: kerstin (female) vs thorsten (male)
//   en: ryan (male) vs lessac (female — replaces amy in issue #20)
// Issue #20 raised every de/en voice to its highest tier available in the
// OFFICIAL rhasspy/piper-voices repo, and switched the de female voice from
// eva_k to kerstin (eva_k only ships x_low upstream; kerstin-medium is the
// official female medium voice chosen by the user on #20 — mls also ships a
// medium tier but is male).
// Issue #22 (user audition): Vietnamese left the official repo — the vi male
// 25hours_single tier was unacceptable in live translation, so BOTH vi packs
// now come from ONE multi-speaker VPBank VITS model (MIT), see
// VI_MULTISPEAKER below.
// The base + variant pairs are consent-gated per pack (issue #10 policy);
// variant packs are OPTIONAL — speech works without them via the fallback.
const HF_PIPER_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main';
const TTS_VOICES = [
  // de/en only (issue #20 max-quality lineup) — vi is served by
  // VI_MULTISPEAKER below (issue #22).
  { id: 'tts-de', path: 'de/de_DE/thorsten/high', model: 'de_DE-thorsten-high', langs: ['de'] },
  { id: 'tts-en', path: 'en/en_US/lessac/high', model: 'en_US-lessac-high', langs: ['en'] },
  { id: 'tts-de-2', path: 'de/de_DE/kerstin/medium', model: 'de_DE-kerstin-medium', langs: ['de'] },
  { id: 'tts-en-2', path: 'en/en_US/ryan/high', model: 'en_US-ryan-high', langs: ['en'] },
];

// Issue #22 (audition winner: Candidate A, MIT): ONE multi-speaker VPBank
// VITS model serves BOTH vi voice packs, each pinned to a DIFFERENT speaker
// of its speaker_id_map via per-pack header metadata (AC-22.7.1):
//   tts-vi   -> speaker 0  "Ngọc Lan"  (femalenorth-01 / default) — Speaker 1 baseline
//   tts-vi-2 -> speaker 2  "Quang Huy" (malenorth-01, male Northern) — Speaker 2+
// Pack ids are UNCHANGED (tts-vi / tts-vi-2), so neuralTtsPackId, the offer
// gates and the consent flow keep working untouched (AC-22.7.3/AC-22.10).
// License: MIT (per model card, AC-22.8 — verified, recorded in docs/models.md).
const HF_VPBANK_BASE = 'https://huggingface.co/CakeByVPBank/piper-pgl-v4-vi_VN-version39_epoch39/resolve/main';
const VI_MULTISPEAKER = {
  file: 'vi_VN-csa-voice-piper-v3-medium',
  rev: '8ea50134bea762f6a1faac671e1a33c41871289c',
  sourceNote: 'CakeByVPBank/piper-v3-vietnamese-5speakers (HF repo renamed; redirects to piper-pgl-v4-vi_VN-version39_epoch39)',
  packs: [
    { id: 'tts-vi', langs: ['vi'], speakerId: 0, speaker: 'Ngọc Lan (femalenorth-01/default, female)' },
    { id: 'tts-vi-2', langs: ['vi'], speakerId: 2, speaker: 'Quang Huy (malenorth-01, male) — issue #22 audition winner' },
  ],
};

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
// Issue #22: optional { speakerId } metadata is written into the container
// header (multi-speaker voice packs pin ONE speaker of their speaker_id_map).
// The key is OMITTED when unset so pre-#22 packs keep byte-identical headers.
function packFiles(files, meta) {
  const fileHeader = files.map((f) => ({ name: f.name, size: f.bytes.length }));
  const headerJson = meta?.speakerId !== undefined ? { files: fileHeader, speakerId: meta.speakerId } : { files: fileHeader };
  const header = Buffer.from(JSON.stringify(headerJson));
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

function writePack(packId, kind, langs, container, packs, speakerId) {
  const file = `${packId}.pack`;
  writeFileSync(join(LOCAL_DIR, file), container);
  copyFileSync(join(LOCAL_DIR, file), join(PUBLIC_MODELS, file));
  const sha = sha256(container);
  const entry = { id: packId, kind, langs, url: `models/${file}`, sha256: sha, bytes: container.length };
  // Issue #22 (AC-22.7.3): the per-pack speaker pin is mirrored into the
  // manifest entry (the pack header remains the offline runtime source).
  if (speakerId !== undefined) entry.speakerId = speakerId;
  packs.push(entry);
  console.log(`  ok ${file}  ${(container.length / 1e6).toFixed(1)} MB  sha256=${sha}${speakerId !== undefined ? `  speakerId=${speakerId}` : ''}`);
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

  // 3c. Piper neural voice packs ---------------------------------------------
  // 3c-i: single-speaker packs (de/en, HuggingFace rhasspy/piper-voices)
  console.log('[3c-i/4] Piper neural voice packs — de/en (HuggingFace: rhasspy/piper-voices)');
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

  // 3c-ii: vi — ONE multi-speaker VPBank model, TWO per-speaker packs
  // (issue #22, AC-22.7.1: per-pack speakerId in the BTPK header; the model
  // is downloaded ONCE and packed twice with different speaker pins).
  console.log('[3c-ii/4] Piper neural voice packs — vi multi-speaker (HuggingFace: CakeByVPBank, MIT)');
  {
    const model = await download(`${HF_VPBANK_BASE}/${VI_MULTISPEAKER.file}.onnx`);
    checkSize(model, 20_000_000, `${VI_MULTISPEAKER.file} onnx`);
    const config = await download(`${HF_VPBANK_BASE}/${VI_MULTISPEAKER.file}.onnx.json`);
    checkSize(config, 1_000, `${VI_MULTISPEAKER.file} config`);
    const configJson = JSON.parse(config.toString('utf8'));
    const numSpeakers = configJson.num_speakers;
    if (!Number.isInteger(numSpeakers) || numSpeakers < 2) {
      throw new Error(`${VI_MULTISPEAKER.file}: config has no usable multi-speaker num_speakers`);
    }
    const idMap = configJson.speaker_id_map || {};
    for (const pack of VI_MULTISPEAKER.packs) {
      // The pinned speaker MUST exist in the model's speaker_id_map (edge
      // case 1) — a wrong pin here would silently voice the wrong speaker.
      const ids = Object.values(idMap);
      if (ids.length && !ids.includes(pack.speakerId)) {
        throw new Error(`${pack.id}: speakerId ${pack.speakerId} not in speaker_id_map ${JSON.stringify(idMap)}`);
      }
      const container = packFiles(
        [
          { name: 'voice.onnx', bytes: model },
          { name: 'voice.onnx.json', bytes: config },
        ],
        { speakerId: pack.speakerId },
      );
      writePack(pack.id, 'tts', pack.langs, container, packs, pack.speakerId);
      console.log(`      speaker: ${pack.speaker}`);
    }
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
    // Issue #22 (QA rebase re-check): preserve the per-pack speakerId mirror
    // in regenerated manifests. Spread only when defined so de/en entries
    // stay byte-identical to main's (no speakerId key on unpinned packs).
    ...(p.speakerId !== undefined ? { speakerId: p.speakerId } : {}),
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
