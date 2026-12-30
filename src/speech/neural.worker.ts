/// <reference lib="webworker" />
/**
 * Neural TTS worker (issue #9): runs the REAL piper-tts-web engine
 * (Piper WASM: piper-phonemize + onnxruntime-web) entirely off the main
 * thread, fed by ModelStore bytes (zero runtime network, AC-NTTS-1).
 *
 * The 46 MB piper-tts-web engine bundle is NOT imported at build time — it
 * is a git-ignored same-origin static asset (public/wasm/piper/, copied by
 * scripts/fetch-models.mjs) lazily imported on the first 'load'. This keeps
 * the app bundle small and treats Piper like every other WASM runtime here.
 *
 * API used (piper-tts-web@1.1.2, verified against the package source):
 *   new PiperWebEngine({
 *     onnxRuntime: new OnnxWebRuntime({ basePath }),        // ort wasm dir
 *     phonemizeRuntime: new PhonemizeWebRuntime({ basePath }), // piper wasm+data dir
 *     voiceProvider,           // fetch(voice) -> [config, modelBytes]
 *   });
 *   await engine.generate(text, voice, 0) -> { file: WAV Blob, duration };
 *   rate is controlled via config.inference.length_scale (set by the main
 *   thread to 1/SPEAK_RATE before the bytes are posted).
 *
 * Protocol (see neural.ts NeuralWorkerInMsg/OutMsg):
 *   in : { type:'load', id, config, model } | { type:'synth', id, text }
 *   out: { type:'ready', id } | { type:'audio', id, wav } | { type:'error', id, message }
 */
import { assetUrl } from '../shared/assetUrl';
import type { PiperVoiceConfig } from './neural';

/** Minimal structural type of the lazily imported engine bundle. */
interface PiperEngineBundle {
  PiperWebEngine: new (opts: {
    onnxRuntime: unknown;
    phonemizeRuntime: unknown;
    voiceProvider: { fetch(voice: string): Promise<[PiperVoiceConfig, ArrayBuffer]> };
  }) => {
    generate(text: string, voice: string, speaker?: number): Promise<{ file: Blob; duration: number }>;
    destroy?: () => void;
  };
  OnnxWebRuntime: new (opts: { basePath: string; numThreads?: number }) => unknown;
  PhonemizeWebRuntime: new (opts: { basePath: string }) => unknown;
}

let bundle: PiperEngineBundle | null = null;
let engine: { generate(text: string, voice: string, speaker?: number): Promise<{ file: Blob }>; destroy?: () => void } | null = null;
let voice: [PiperVoiceConfig, ArrayBuffer] | null = null;

const PIPER_ONNX_BASE = assetUrl('wasm/piper/onnx/');
const PIPER_BASE = assetUrl('wasm/piper/');

async function loadBundle(): Promise<PiperEngineBundle> {
  if (!bundle) {
    // Runtime-chosen specifier: Vite leaves this dynamic import as-is.
    bundle = (await import(/* @vite-ignore */ PIPER_BASE + 'piper-tts-web.js')) as PiperEngineBundle;
  }
  return bundle;
}

self.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data as { type: string; id: number; text?: string; config?: PiperVoiceConfig; model?: ArrayBuffer };
  try {
    if (msg.type === 'load') {
      if (!msg.config || !msg.model) throw new Error('neural TTS load message missing config/model');
      engine?.destroy?.();
      voice = [msg.config, msg.model];
      // A fresh engine per load: the onnx session cache keys on the model
      // object, so reusing an engine across voice switches is unsafe.
      const mod = await loadBundle();
      engine = new mod.PiperWebEngine({
        // numThreads 1: avoids SharedArrayBuffer/cross-origin-isolation
        // requirements inside the worker (ort falls back cleanly).
        onnxRuntime: new mod.OnnxWebRuntime({ basePath: PIPER_ONNX_BASE, numThreads: 1 }),
        phonemizeRuntime: new mod.PhonemizeWebRuntime({ basePath: PIPER_BASE }),
        voiceProvider: {
          async fetch() {
            if (!voice) throw new Error('no neural voice loaded');
            return voice;
          },
        },
      });
      self.postMessage({ type: 'ready', id: msg.id });
      return;
    }
    if (msg.type === 'synth') {
      if (!engine) throw new Error('neural TTS engine not loaded — send load first');
      const res = await engine.generate(String(msg.text), 'voice', 0);
      const wav = await res.file.arrayBuffer();
      self.postMessage({ type: 'audio', id: msg.id, wav }, [wav]);
      return;
    }
    throw new Error(`Unknown neural TTS worker message type '${msg.type}'`);
  } catch (err) {
    self.postMessage({
      type: 'error',
      id: msg.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
