/// <reference lib="webworker" />
/**
 * Neural TTS worker (issue #9): runs the REAL piper-tts-web engine
 * (Piper WASM: piper-phonemize + onnxruntime-web) entirely off the main
 * thread, fed by ModelStore bytes (zero runtime network, AC-NTTS-1).
 *
 * piper-tts-web is IMPORTED AND BUNDLED at build time (QA defect: its dist
 * file is a bundler-targeted build — bare `@huggingface/transformers`
 * import + package-relative dynamic imports — a browser can never load it
 * standalone from /wasm/piper/). Vite resolves the bare specifiers and
 * bundles the whole graph into this LAZY worker chunk (only fetched when
 * neural TTS is first used; the main bundle stays small).
 *
 * Zero-cloud (AC-TTS-5 / AC-NTTS-1):
 *  - voice bytes come ONLY from the main thread (ModelStore cache);
 *  - the onnx wasm binaries are pinned to the same-origin
 *    /wasm/piper/onnx/ dir; @huggingface/transformers sets a jsdelivr CDN
 *    default for ort's wasmPaths at import time, so the worker RE-ASSERTS
 *    the local path after engine construction — nothing on the synthesis
 *    path can hit a CDN;
 *  - piper_phonemize.wasm/.data load from the same-origin /wasm/piper/
 *    (downloaded by scripts/fetch-models.mjs).
 *
 * Protocol (see neural.ts NeuralWorkerInMsg/OutMsg):
 *   in : { type:'load', id, config, model } | { type:'synth', id, text, lengthScale? }
 *   out: { type:'ready', id } | { type:'audio', id, wav } | { type:'error', id, message }
 */
import * as Ort from 'onnxruntime-web';
import { OnnxWebRuntime, PhonemizeWebRuntime, PiperWebEngine } from 'piper-tts-web';
import { MAX_DROP_FRACTION, validPhonemeIds, type PhonemeIdMap } from './phonemeGuard';
import { resolvePackSpeakerId, type PiperVoiceConfig } from './neural';
// Issue #28 (WD-7): session options for the ORT namespace (arena off).
import { withoutCpuMemArena } from './ortSessionOptions';

/** Voice data handed to the piper engine: [config, onnx model bytes]. */
type VoiceData = [
  (PiperVoiceConfig & { speaker_id_map: Record<string, number>; num_speakers: number; espeak: { voice: string } }),
  Uint8Array,
];

let engine: {
  generate(text: string, voice: string, speaker?: number): Promise<{ file: Blob }>;
  destroy?: () => void;
} | null = null;
let voice: VoiceData | null = null;
/**
 * Per-pack speaker pin (issue #22, AC-22.7.2): the speaker index this pack
 * is configured with, resolved (clamped/wrapped) against the loaded config's
 * num_speakers — edge case 1: an out-of-range pin wraps, it never crashes
 * and never silently falls back to a wrong speaker. undefined for packs
 * without a speaker config = the engine default (pre-#22 behavior).
 */
let packSpeaker: number | undefined = undefined;
/** Pack id of the loaded voice (error observability, issue #16, AC-1/AC-7). */
let loadedPackId = 'tts-<unknown>';
/** In-map phoneme token ids of the loaded voice (guard, issue #16). */
let validIds = new Set<number>([0]);
/**
 * length_scale of the LOADED config (issue #11 QA loop 1, Defect 2): the
 * per-synth override mutates `voice[0].inference`, so synths WITHOUT an
 * explicit override must restore this base value — a per-speaker offset
 * must never stick to the loaded voice.
 */
let baseLengthScale: number | null = null;

/**
 * Build a fresh engine for the loaded voice. A fresh engine per load: the
 * lib's ort session cache keys on the model object and must not be reused
 * across voice switches. The asset bases arrive ABSOLUTE from the main
 * thread (a worker cannot resolve vite's relative base './' — its relative
 * URLs would resolve against the worker script location, not the page).
 */
async function buildEngine(bases: { piperBase: string; onnxBase: string }): Promise<void> {
  if (!voice) throw new Error('no neural voice loaded');
  const rawPhonemize = new PhonemizeWebRuntime({ basePath: bases.piperBase });
  engine = new PiperWebEngine({
    // numThreads 1: avoids SharedArrayBuffer/cross-origin-isolation
    // requirements inside the worker (ort falls back cleanly).
    // Issue #28 (WD-7): the ort namespace handed to piper has
    // `InferenceSession.create` wrapped so every session is created with
    // `{ enableCpuMemArena: false }` — an onnxruntime-web wasm-backend
    // session option (piper-tts-web has no option passthrough of its own;
    // smoke-checked: accepted by the wasm backend, output bit-identical).
    onnxRuntime: new OnnxWebRuntime({ ort: withoutCpuMemArena(Ort), basePath: bases.onnxBase, numThreads: 1 }),
    // Issue #16 (AC-2/AC-3): filter out-of-map phoneme ids BEFORE the ONNX
    // call — the raw espeak codes the phonemizer emits can exceed the voice
    // model's trained id space (crash class: Gather OOB). Degenerate
    // sequences (nothing left / mostly out-of-map) are REJECTED with a clear
    // error instead of synthesized as garbage.
    phonemizeRuntime: {
      phonemize: async (text: string, voiceData: unknown) => {
        const result = await rawPhonemize.phonemize(text, voiceData);
        return guardPhonemeResult(result, validIds);
      },
    } as unknown as PhonemizeWebRuntime,
    voiceProvider: {
      async fetch() {
        if (!voice) throw new Error('no neural voice loaded');
        return voice;
      },
    },
  });
  // Zero-cloud hardening: defeat the @huggingface/transformers import-time
  // CDN default (jsdelivr wasmPaths) on the ort env we actually use.
  (Ort.env.wasm as { wasmPaths: string }).wasmPaths = bases.onnxBase;
}

/**
 * Guard a phonemize result (issue #16, AC-2/AC-3): drop out-of-map ids; a
 * degenerate sequence (empty after filtering, or mostly out-of-map) rejects
 * with a clear error instead of synthesizing garbage audio.
 */
function guardPhonemeResult(
  result: { phoneme_ids: number[]; phonemes: string[]; text: string },
  valid: ReadonlySet<number>,
): { phoneme_ids: number[]; phonemes: string[]; text: string } {
  const keptIds: number[] = [];
  const keptPhonemes: string[] = [];
  let dropped = 0;
  for (let i = 0; i < result.phoneme_ids.length; i++) {
    const id = result.phoneme_ids[i];
    if (valid.has(id)) {
      keptIds.push(id);
      keptPhonemes.push(result.phonemes?.[i] ?? '');
    } else {
      dropped += 1;
    }
  }
  // Issue #16 (AC-3): reject DEGENERATE sequences — nothing left after the
  // filter, or more than 20% of the ids dropped (model/espeak-data mismatch
  // too fundamental to synthesize sensibly). The clear error becomes a
  // Web Speech fallback in the caller (existing onSynthesisError path).
  const total = keptIds.length + dropped;
  const dropFraction = dropped / Math.max(1, total);
  if (keptIds.length === 0 || dropFraction > MAX_DROP_FRACTION) {
    throw new Error(
      `phoneme guard: sequence unusable (${dropped} of ${total} ids out of the voice's id space)` +
        ` — the installed espeak data does not match this voice model`,
    );
  }
  return { phoneme_ids: keptIds, phonemes: keptPhonemes, text: result.text };
}

self.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data as {
    type: string;
    id: number;
    text?: string;
    config?: PiperVoiceConfig;
    model?: ArrayBuffer;
    piperBase?: string;
    onnxBase?: string;
    speakerId?: number;
    lengthScale?: number;
  };
  try {
    if (msg.type === 'load') {
      if (!msg.config || !msg.model) throw new Error('neural TTS load message missing config/model');
      if (!msg.piperBase || !msg.onnxBase) throw new Error('neural TTS load message missing asset base URLs');
      engine?.destroy?.();
      voice = [msg.config as VoiceData[0], new Uint8Array(msg.model)];
      baseLengthScale = voice[0].inference?.length_scale ?? null;
      loadedPackId = (msg as { packId?: string }).packId ?? loadedPackId;
      // Issue #22 (AC-22.7.2 + edge case 1): resolve the pack's speaker pin
      // against the config's num_speakers (clamp/wrap, never crash).
      packSpeaker = resolvePackSpeakerId(msg.speakerId, voice[0].num_speakers);
      // The voice's id space (issue #16): every phoneme id the model knows.
      validIds = validPhonemeIds(voice[0].phoneme_id_map as PhonemeIdMap);
      await buildEngine({ piperBase: msg.piperBase, onnxBase: msg.onnxBase });
      self.postMessage({ type: 'ready', id: msg.id });
      return;
    }
    if (msg.type === 'synth') {
      if (!engine) throw new Error('neural TTS engine not loaded — send load first');
      if (!voice) throw new Error('no neural voice loaded');
      // Per-speaker length_scale (issue #11, AC-9/AC-14): applied for THIS
      // synthesis only — an explicit value replaces the config's, an absent
      // one RESTORES the loaded base (no override ever sticks, Defect 2).
      const target =
        typeof msg.lengthScale === 'number' && Number.isFinite(msg.lengthScale)
          ? msg.lengthScale
          : baseLengthScale;
      if (target !== null) {
        voice[0].inference = { ...voice[0].inference, length_scale: target };
      }
      // Issue #22 (AC-22.7.2): the pack's configured speaker (multi-speaker
      // VITS) is used for EVERY synth on this pack; undefined = engine
      // default speaker, exactly the pre-#22 single-speaker behavior.
      const res = await engine.generate(String(msg.text), 'voice', packSpeaker);
      const wav = await res.file.arrayBuffer();
      self.postMessage({ type: 'audio', id: msg.id, wav }, [wav]);
      return;
    }
    throw new Error(`Unknown neural TTS worker message type '${msg.type}'`);
  } catch (err) {
    // Issue #16 (AC-1/AC-7): every worker error names the failing voice pack
    // so the App banner and QA logs identify WHICH voice failed.
    self.postMessage({
      type: 'error',
      id: msg.id,
      message: `voice pack ${loadedPackId}: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
};
