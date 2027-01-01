/**
 * ASR benchmark runner (issue #51, AC-ASR-2) — headless on macOS.
 *
 * Arms:
 *   0  tinyasr-beam1   — today's production config (control). Runs the REAL
 *                        tinyasr C-API path under Node: instantiateTinyAsr +
 *                        tinyasr_load + tinyasr_session_new(beam=1) + push +
 *                        finish, with the REAL pack container (unpackPack) and
 *                        the REAL event mapping (mapTinyAsrEvents) — imported
 *                        from src/ via node --experimental-strip-types.
 *   1  tinyasr-beam4   — the same C-API path with beam=4 second pass.
 *   2  whisper-base-q5_1 — whisper.cpp (brew 1.9.6, native arm64) over the
 *                        SAME 16 kHz wav files. Quality numbers are runtime-
 *                        independent (same ggml model the WASM would run);
 *                        LATENCY here is native-Mac latency, NOT device
 *                        latency (AC-ASR-4b is device-verified separately).
 *   3  whisper-small-q5_1 — optional stretch arm (--arms all).
 *
 * Output: results.json (per-arm per-clip + aggregates) next to this script.
 * Usage: node --experimental-strip-types scripts/asr-bench/run.mjs [--arms a,b] [--langs de,vi]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const AUDIO = join(HERE, 'fixtures', 'audio');
const FXDL = '/tmp/asr-bench-fx';
const corpus = JSON.parse(readFileSync(join(HERE, 'corpus.json'), 'utf8'));

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
};
const ARMS = (arg('--arms', 'tinyasr-beam1,tinyasr-beam4,whisper-base-q5_1')).split(',');
const LANGS = (arg('--langs', 'de,vi')).split(',');

// --- REAL repo modules (node --experimental-strip-types) --------------------
const { unpackPack } = await import(join(ROOT, 'src/models/packArchive.ts'));
const { instantiateTinyAsr, inflateIfGzip, mapTinyAsrEvents } = await import(join(ROOT, 'src/asr/tinyasr.ts'));
const { readWav } = await import(join(HERE, 'wav.mjs'));
const { clipWer, isGarbledClip, isFragmentFinal, wordCount } = await import(join(HERE, 'wer.mjs'));

// --- shared tinyasr module state (one wasm instantiation, one load per lang)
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
  return { text, wallMs, decodeMs: null }; // stderr carries the load/encode breakdown; wall is the honest upper bound incl. model load
}

// --- arms -------------------------------------------------------------------
// MERGE with any existing results.json so partial re-runs (--arms X) extend the
// run of record instead of overwriting it (earlier per-arm invocations survive).
const prior = existsSync(join(HERE, 'results.json'))
  ? JSON.parse(readFileSync(join(HERE, 'results.json'), 'utf8'))
  : { arms: {} };
const results = { corpus: corpus.counts, generatedAt: new Date().toISOString(), arms: { ...prior.arms } };

for (const lang of LANGS) {
  const clips = corpus.clips.filter((c) => c.lang === lang);
  for (const arm of ARMS) {
    console.log(`\n=== arm ${arm} / ${lang} (${clips.length} clips) ===`);
    const perClip = [];
    if (arm.startsWith('tinyasr')) {
      const beam = arm.endsWith('beam4') ? 4 : 1;
      const st = await tinyasrLoad(lang);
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
      const modelPath = join(FXDL, `ggml-${arm.replace('whisper-', '')}.bin`);
      if (!existsSync(modelPath)) throw new Error(`whisper model missing: ${modelPath}`);
      for (const clip of clips) {
        let out;
        try {
          out = whisperTranscribe(modelPath, join(AUDIO, clip.file), lang);
        } catch (err) {
          out = { text: '', wallMs: null, error: String(err.message ?? err) };
        }
        perClip.push(record(clip, out));
        process.stdout.write(`  ${clip.id} ${out.wallMs ?? '-'}ms ${out.error ?? ''}\n`);
      }
    } else {
      throw new Error(`unknown arm ${arm}`);
    }
    results.arms[`${arm}:${lang}`] = summarize(perClip);
  }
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
  const bySet = {};
  for (const set of [...new Set(perClip.map((c) => c.set))]) {
    const cs = ok.filter((c) => c.set === set);
    const d = cs.reduce((s, c) => s + c.distance, 0);
    const rw = cs.reduce((s, c) => s + c.refWords, 0);
    bySet[set] = { clips: cs.length, corpusWer: rw ? d / rw : 0, garbledClips: cs.filter((c) => c.garbled).length, clipWer: cs.map((c) => c.wer) };
  }
  return {
    clips: perClip.length,
    errors: perClip.length - ok.length,
    corpusWer: refW ? dist / refW : 0,
    garbledClips: ok.filter((c) => c.garbled).length,
    fragmentFinals: ok.filter((c) => isFragmentFinal(c.hypText)).length,
    medianLatencyMs: median(ok.map((c) => c.latencyMs).filter((x) => x != null)),
    p95LatencyMs: p95(ok.map((c) => c.latencyMs).filter((x) => x != null)),
    bySet,
    clips: perClip,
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

writeFileSync(join(HERE, 'results.json'), JSON.stringify(results, null, 2) + '\n');
console.log('\nresults.json written');
for (const [k, v] of Object.entries(results.arms)) {
  console.log(`${k}: corpusWER=${(v.corpusWer * 100).toFixed(1)}% garbled=${v.garbledClips} fragments=${v.fragmentFinals} p50=${v.medianLatencyMs}ms p95=${v.p95LatencyMs}ms`);
}
