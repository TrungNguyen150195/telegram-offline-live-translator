/**
 * Fetch the fixed benchmark corpus AUDIO (issue #51, AC-ASR-1) into the
 * gitignored fixtures dir:
 *   1. Downloads the FLEURS de/vi test tars + header-less TSVs ONCE into
 *      /tmp/asr-bench-fx (tar sha256s pinned in README.md).
 *   2. Extracts ONLY the manifest clips' wavs (FLEURS layout: test/<file>).
 *   3. Synthesizes the de-frag clips (the REAL #49 fragment utterances) with
 *      macOS `say` (Anna voice, 16 kHz mono wav) — FLEURS has no sub-5-word
 *      clips (verified), so the fragment class cannot be sourced from it.
 *   4. Writes fixtures/sha256.txt with EVERY clip's digest.
 *
 * Re-runnable: skips existing downloads, re-verifies everything.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, 'fixtures');
const AUDIO = join(FX, 'audio');
const DL = '/tmp/asr-bench-fx';
const corpus = JSON.parse(readFileSync(join(HERE, 'corpus.json'), 'utf8'));

const SOURCES = {
  de: {
    tar: 'https://huggingface.co/datasets/google/fleurs/resolve/main/data/de_de/audio/test.tar.gz',
    tsv: 'https://huggingface.co/datasets/google/fleurs/resolve/main/data/de_de/test.tsv',
  },
  vi: {
    tar: 'https://huggingface.co/datasets/google/fleurs/resolve/main/data/vi_vn/audio/test.tar.gz',
    tsv: 'https://huggingface.co/datasets/google/fleurs/resolve/main/data/vi_vn/test.tsv',
  },
};

mkdirSync(AUDIO, { recursive: true });
mkdirSync(DL, { recursive: true });
const tarShas = {};

for (const [lang, src] of Object.entries(SOURCES)) {
  const tarPath = join(DL, `${lang}_test.tar.gz`);
  if (!existsSync(tarPath)) {
    console.log(`downloading ${lang} test tar…`);
    execFileSync('curl', ['-sL', '-o', tarPath, src.tar], { stdio: ['ignore', 'ignore', 'inherit'] });
  }
  const h = createHash('sha256');
  h.update(readFileSync(tarPath));
  tarShas[`${lang}_test.tar.gz`] = h.digest('hex');

  const tsvPath = join(FX, `${lang}_test.tsv`);
  if (!existsSync(tsvPath)) execFileSync('curl', ['-sL', '-o', tsvPath, src.tsv]);
}

// 2) extract ONLY the FLEURS manifest clips (layout: test/<file>)
for (const lang of Object.keys(SOURCES)) {
  const clips = corpus.clips.filter((c) => c.lang === lang && !c.file.startsWith('synthetic-'));
  const missing = clips.filter((c) => !existsSync(join(AUDIO, c.file)));
  if (missing.length === 0) {
    console.log(`${lang}: all ${clips.length} FLEURS clips already extracted`);
    continue;
  }
  const args = ['-xzf', join(DL, `${lang}_test.tar.gz`), '-C', AUDIO];
  for (const c of missing) args.push(`test/${c.file}`);
  try {
    execFileSync('tar', args, { stdio: ['ignore', 'ignore', 'inherit'] });
  } catch {
    // fallback: glob per clip (layouts without the test/ prefix)
    const globs = missing.map((c) => `*${c.file}`);
    execFileSync('tar', ['-xzf', join(DL, `${lang}_test.tar.gz`), '-C', AUDIO, ...globs], { stdio: ['ignore', 'ignore', 'inherit'] });
    // flatten whatever nested dirs landed into AUDIO/
    for (const dir of ['test']) {
      const nested = join(AUDIO, dir);
      if (!existsSync(nested)) continue;
      for (const e of readdirSync(nested)) copyFileSync(join(nested, e), join(AUDIO, e));
      rmSync(nested, { recursive: true, force: true });
    }
  }
  console.log(`${lang}: extracted ${missing.length} clips`);
}

// flatten: bsdtar preserves the `test/` path component — move wavs up
const nested = join(AUDIO, 'test');
if (existsSync(nested)) {
  for (const e of readdirSync(nested)) copyFileSync(join(nested, e), join(AUDIO, e));
  rmSync(nested, { recursive: true, force: true });
}

// 3) synthesize the de-frag clips with macOS say (Anna, 16 kHz mono wav)
const fragClips = corpus.clips.filter((c) => c.file.startsWith('synthetic-'));
for (const c of fragClips) {
  const out = join(AUDIO, c.file);
  if (existsSync(out)) continue;
  execFileSync('say', ['-v', 'Anna', '--data-format=LEI16@16000', '-o', out, c.reference]);
  console.log(`say: ${c.file} "${c.reference}"`);
}

// 4) pin every clip's digest
const digests = [];
for (const c of corpus.clips) {
  const p = join(AUDIO, c.file);
  if (!existsSync(p)) throw new Error(`missing clip audio: ${c.file}`);
  const h = createHash('sha256');
  h.update(readFileSync(p));
  digests.push(`${h.digest('hex')}  ${c.file}  (${c.id})`);
}
writeFileSync(join(FX, 'sha256.txt'), digests.join('\n') + '\n');
console.log(`OK: ${corpus.clips.length} clips in fixtures/audio; digests in fixtures/sha256.txt`);
console.log('TAR SHA256:', JSON.stringify(tarShas));
