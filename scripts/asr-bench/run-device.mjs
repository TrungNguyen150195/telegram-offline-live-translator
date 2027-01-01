/**
 * ASR benchmark ROUND-2 runner (issue #51, device-podcast class).
 *
 * Same 4 arms, same pinned wer.mjs, but over the REAL device-podcast class
 * ONLY (10 x 25 s German comedy/talk podcast clips, MacBook-speaker ->
 * MacBook-mic acoustic capture; see device-corpus.mjs). Written as a SIBLING
 * of run.mjs (same tinyasr C-API path, same whisper-cli invocation, same
 * record/summarize shape) instead of extending run.mjs, so the round-1 run
 * of record (results.json) stays untouched; round 2 writes results-device.json.
 *
 * REFERENCE CAVEAT (mandatory, also in REPORT.md): the references are
 * whisper-small AUTO-DRAFTS of the device audio — the whisper arms are
 * graded against errors of their own model family, so their WER is
 * optimistically biased; tinyasr WER is likely OVERSTATED. See REPORT.md.
 *
 * Usage: node --experimental-strip-types scripts/asr-bench/run-device.mjs [--arms a,b]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const AUDIO = join(HERE, 'fixtures', 'device-podcast');
const MODELS_DIR = process.env.WHISPER_MODELS ?? '/tmp/whisper-models'; // round-1 fallback: /tmp/asr-bench-fx
const corpus = JSON.parse(readFileSync(join(HERE, 'corpus.json'), 'utf8'));

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
};
const ARMS = (arg('--arms', 'tinyasr-beam1,tinyasr-beam4,whisper-base-q5_1,whisper-small-q5_1')).split(',');

const clips = corpus.clips.filter((c) => c.set === 'device-podcast');
if (clips.length !== 10) throw new Error(`device-podcast class missing from corpus.json — run corpus.mjs (got ${clips.length})`);
for (const c of clips) if (!existsSync(join(AUDIO, c.file))) throw new Error(`device wav missing: ${join(AUDIO, c.file)}`);

// --- REAL repo modules (node --experimental-strip-types), same as run.mjs ---
const { unpackPack } = await import(join(ROOT, 'src/models/packArchive.ts'));
const { instantiateTinyAsr, inflateIfGzip, mapTinyAsrEvents } = await import(join(ROOT, 'src/asr/tinyasr.ts'));
const { readWav } = await import(join(HERE, 'wav.mjs'));
const { clipWer, isGarbledClip, isFragmentFinal } = await import(join(HERE, 'wer.mjs'));

const WASM_PATH = join(ROOT, 'public/wasm/tinyasr.wasm');
if (!existsSync(WASM_PATH)) throw new Error('public/wasm/tinyasr.wasm missing — run npm run fetch:models first');

async function tinyasrLoad(lang) {
  const ex = instantiateTinyAsr(readFileSync(WASM_PATH).buffer, () => performance.now());
  const pack = unpackPack(new Uint8Array(readFileSync(join(ROOT, `public/models/tinyasr-${lang}.pack`))));
  const modelFile = pack.find((f) => f.name === 'model.tzf.gz');
  const vadFile = pack.find((f) => f.name === 'vad.onnx.gz');
  if (!modelFile || !vadFile) throw new Error(`tinyasr-${lang}.pack missing model/vad entries`);
  const model = await inflateIfGzip(modelFile.bytes);
  const vad = await inflateIfGzip(vadFile.bytes);
  const ERR_CAP = 512;
  const mp = ex.tinyasr_alloc(model.length);
  new Uint8Array(ex.memory.buffer).set(model, mp);
  const vp = ex.tinyasr_alloc(vad.length);
  new Uint8Array(ex.memory.buffer).set(vad, vp);
  const err = ex.tinyasr_alloc(ERR_CAP);
  new Uint8Array(ex.memory.buffer)[err] = 0;
  const modelsPtr = ex.tinyasr_load(mp, model.length, vp, vad.length, err, ERR_CAP);
  const reason = (() => {
    const mem = new Uint8Array(ex.memory.buffer);
    let end = err;
    while (end < mem.length && mem[end] !== 0) end++;
    return new TextDecoder().decode(mem.subarray(err, end));
  })();
  if (!modelsPtr) throw new Error(`tinyasr_load failed for ${lang}: ${reason}`);
  return { ex, modelsPtr, lang, ERR_CAP };
}

function tinyasrTranscribe({ ex, modelsPtr, lang, ERR_CAP }, pcm, beam) {
  const cstr = (s) => {
    const b = new TextEncoder().encode(s + '\0');
    const p = ex.tinyasr_alloc(b.length);
    new Uint8Array(ex.memory.buffer).set(b, p);
    return p;
  };
  const err = ex.tinyasr_alloc(ERR_CAP);
  new Uint8Array(ex.memory.buffer)[err] = 0;
  const langPtr = cstr(lang);
  try {
    const t0 = Date.now();
    const session = ex.tinyasr_session_new(modelsPtr, langPtr, ex.tinyasr_clock(), beam, 0, err, ERR_CAP);
    if (!session) throw new Error(`tinyasr_session_new failed (beam=${beam})`);
    const p = ex.tinyasr_alloc(pcm.length * 4);
    new Float32Array(ex.memory.buffer, p, pcm.length).set(pcm);
    const events = JSON.parse(ptrJson(ex, ex.tinyasr_session_push(session, p, pcm.length)) || '[]');
    const finEvents = JSON.parse(ptrJson(ex, ex.tinyasr_session_finish(session)) || '[]');
    ex.tinyasr_session_free(session);
    const decodeMs = Date.now() - t0;
    const mapped = mapTinyAsrEvents([...events, ...finEvents]);
    return {
      text: mapped.finals.map((f) => f.text).join(' '),
      partialCount: mapped.partials.length,
      decodeMs,
    };
  } finally {
    ex.tinyasr_dealloc(err, ERR_CAP);
    ex.tinyasr_dealloc(langPtr, Buffer.byteLength(lang) + 1);
  }
}

function ptrJson(ex, ptr) {
  if (!ptr) return '';
  const mem = new Uint8Array(ex.memory.buffer);
  let end = ptr;
  while (end < mem.length && mem[end] !== 0) end++;
  return new TextDecoder().decode(mem.subarray(ptr, end));
}

function whisperModelPath(arm) {
  const name = `ggml-${arm.replace('whisper-', '')}.bin`;
  for (const dir of [MODELS_DIR, '/tmp/asr-bench-fx']) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  throw new Error(`whisper model missing: ${name} (searched ${MODELS_DIR} and /tmp/asr-bench-fx)`);
}

function whisperTranscribe(modelPath, wavPath, lang) {
  const t0 = Date.now();
  const res = spawnSync('whisper-cli', ['-m', modelPath, '-f', wavPath, '-l', lang, '-nt'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 300000,
  });
  const wallMs = Date.now() - t0;
  if (res.status !== 0) throw new Error(`whisper-cli failed (${res.status}): ${String(res.stderr).slice(-300)}`);
  const text = (res.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).join(' ').trim();
  return { text, wallMs, decodeMs: null }; // wall includes model load — honest upper bound (round-1 convention)
}

// MERGE with any existing results-device.json so partial re-runs (--arms X)
// extend the round-2 run of record instead of overwriting it (run.mjs pattern).
const priorPath = join(HERE, 'results-device.json');
const prior = existsSync(priorPath) ? JSON.parse(readFileSync(priorPath, 'utf8')) : { arms: {} };
const results = {
  corpusSet: 'device-podcast (REAL podcast audio, MacBook speaker->mic acoustic chain)',
  referenceCaveat:
    'References are whisper-small AUTO-DRAFTS of the device audio. Whisper arms are graded against errors of their own model family (optimistic for whisper); tinyasr WER is likely OVERSTATED. Read headline numbers with this bias in mind.',
  generatedAt: new Date().toISOString(),
  arms: { ...prior.arms },
};

for (const arm of ARMS) {
  console.log(`\n=== arm ${arm} / de (${clips.length} device-podcast clips) ===`);
  const perClip = [];
  if (arm.startsWith('tinyasr')) {
    const beam = arm.endsWith('beam4') ? 4 : 1;
    const st = await tinyasrLoad('de');
    try {
      for (const clip of clips) {
        const { pcm } = readWav(readFileSync(join(AUDIO, clip.file)));
        let out;
        try {
          out = tinyasrTranscribe(st, pcm, beam);
        } catch (err) {
          out = { text: '', decodeMs: null, error: String(err.message ?? err) };
        }
        perClip.push(record(clip, out));
        process.stdout.write(`  ${clip.id} ${out.decodeMs ?? '-'}ms ${out.error ?? ''}\n`);
      }
    } finally {
      st.ex.tinyasr_free(st.modelsPtr);
    }
  } else if (arm.startsWith('whisper')) {
    const modelPath = whisperModelPath(arm);
    for (const clip of clips) {
      let out;
      try {
        out = whisperTranscribe(modelPath, join(AUDIO, clip.file), 'de');
      } catch (err) {
        out = { text: '', wallMs: null, error: String(err.message ?? err) };
      }
      perClip.push(record(clip, out));
      process.stdout.write(`  ${clip.id} ${out.wallMs ?? '-'}ms ${out.error ?? ''}\n`);
    }
  } else {
    throw new Error(`unknown arm ${arm}`);
  }
  results.arms[`${arm}:de`] = summarize(perClip);
}

function record(clip, out) {
  const w = clipWer(clip.werReference ?? clip.reference, out.text ?? '');
  return {
    id: clip.id,
    set: clip.set,
    refWords: w.refWords,
    hypWords: w.hypWords,
    distance: w.distance,
    wer: w.wer,
    garbled: isGarbledClip(w.wer),
    refText: clip.reference,
    hypText: (out.text ?? '').slice(0, 400),
    latencyMs: out.decodeMs ?? out.wallMs ?? null,
    latencyInclLoad: out.wallMs != null,
    error: out.error ?? null,
  };
}

function summarize(perClip) {
  const ok = perClip.filter((c) => !c.error);
  const dist = ok.reduce((s, c) => s + c.distance, 0);
  const refW = ok.reduce((s, c) => s + c.refWords, 0);
  const perClipList = perClip;
  return {
    clips: perClip.length,
    errorCount: perClip.length - ok.length,
    corpusWer: refW ? dist / refW : 0,
    garbledClips: ok.filter((c) => c.garbled).length,
    fragmentFinals: ok.filter((c) => isFragmentFinal(c.hypText)).length,
    medianLatencyMs: median(ok.map((c) => c.latencyMs).filter((x) => x != null)),
    p95LatencyMs: p95(ok.map((c) => c.latencyMs).filter((x) => x != null)),
    clipWer: perClipList.map((c) => c.wer),
    perClip: perClipList,
  };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}
function p95(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] : null;
}

writeFileSync(join(HERE, 'results-device.json'), JSON.stringify(results, null, 2) + '\n');
console.log('\nresults-device.json written');
for (const [k, v] of Object.entries(results.arms)) {
  console.log(`${k}: devicePodcastWER=${(v.corpusWer * 100).toFixed(1)}% garbled=${v.garbledClips} errors=${v.errorCount} p50=${v.medianLatencyMs}ms p95=${v.p95LatencyMs}ms`);
}
