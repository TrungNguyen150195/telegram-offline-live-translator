/// <reference lib="webworker" />
/**
 * TinyASR recognition worker (real ASR engine, AC-3/AC-5).
 *
 * Runs the official tinyasr WASM build (https://github.com/dkaraush) in a
 * dedicated worker so streaming inference never blocks caption rendering.
 * The C-API usage mirrors the official web demo (web/index.html in the
 * tinyasr repository); nothing here is guessed.
 *
 * Message protocol (main-thread side: src/asr/real.ts):
 *
 *   main -> worker:
 *     { type: 'load', wasm, model, vad, lang }
 *        wasm  (ArrayBuffer) — tinyasr single-thread WASM binary (same-origin asset)
 *        model (ArrayBuffer) — TinyASR .tzf (possibly gzip-compressed, from the pack)
 *        vad  (ArrayBuffer)  — Silero VAD onnx (possibly gzip-compressed, from the pack)
 *        lang — recognition language code ('de' | 'en' | 'vi')
 *     { type: 'audio', pcm: Float32Array }   buffer transferred, 16 kHz mono
 *     { type: 'reset' }                      drop the session, keep the model (AC-8)
 *     { type: 'finish' }                     flush the open segment at end of session
 *
 *   worker -> main:
 *     { type: 'ready' }
 *     { type: 'events', events: unknown[] }  raw tinyasr events from push
 *     { type: 'final',  events: unknown[] }  events flushed by finish
 *     { type: 'error',  message: string }
 */
import { inflateIfGzip, instantiateTinyAsr, readCStr, type TinyAsrExports } from './tinyasr';

type InMsg =
  | { type: 'load'; wasm: ArrayBuffer; model: ArrayBuffer; vad: ArrayBuffer; lang: string }
  | { type: 'audio'; pcm: Float32Array }
  | { type: 'reset' }
  | { type: 'finish' };

const ERR_CAP = 512;
let ex: TinyAsrExports | null = null;
let modelsPtr = 0;
let session = 0;
let sessionLang = '';

function post(msg: Record<string, unknown>): void {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);
}

function fail(message: string): void {
  post({ type: 'error', message });
}

function heap(ex_: TinyAsrExports): Uint8Array {
  return new Uint8Array(ex_.memory.buffer);
}

/** Allocate a NUL-terminated UTF-8 string in wasm memory. */
function cstr(ex_: TinyAsrExports, s: string): { ptr: number; len: number } {
  const bytes = new TextEncoder().encode(s + '\0');
  const ptr = ex_.tinyasr_alloc(bytes.byteLength);
  heap(ex_).set(bytes, ptr);
  return { ptr, len: bytes.byteLength };
}

function freeC(ex_: TinyAsrExports, s: { ptr: number; len: number }): void {
  ex_.tinyasr_dealloc(s.ptr, s.len);
}

/** Allocate and copy a byte buffer into wasm memory. */
function copyIn(ex_: TinyAsrExports, bytes: Uint8Array): { ptr: number; len: number } {
  const ptr = ex_.tinyasr_alloc(bytes.byteLength);
  heap(ex_).set(bytes, ptr);
  return { ptr, len: bytes.byteLength };
}

function newSession(modelsPtr_: number, lang: string): number {
  if (!ex) throw new Error('tinyasr: module not instantiated');
  const err = ex.tinyasr_alloc(ERR_CAP);
  try {
    heap(ex)[err] = 0;
    const langC = cstr(ex, lang);
    try {
      // beam=1 (greedy streaming + greedy second pass), lowCpu=0 — same as the
      // official web demo's BEAM setting.
      const s = ex.tinyasr_session_new(modelsPtr_, langC.ptr, ex.tinyasr_clock(), 1, 0, err, ERR_CAP);
      const reason = readCStr(ex, err);
      if (!s) throw new Error(reason || `tinyasr: could not start a session for '${lang}'`);
      return s;
    } finally {
      freeC(ex, langC);
    }
  } finally {
    ex.tinyasr_dealloc(err, ERR_CAP);
  }
}

function emit(strPtr: number, kind: 'events' | 'final'): void {
  if (!ex || !strPtr) return;
  const json = readCstrSafe(strPtr);
  if (!json) return;
  let events: unknown[];
  try {
    events = JSON.parse(json) as unknown[];
  } catch (err) {
    fail(`tinyasr produced unparsable events: ${String(err)}`);
    return;
  }
  if (Array.isArray(events) && events.length > 0) post({ type: kind, events });
}

function readCstrSafe(ptr: number): string {
  return ex ? readCStr(ex, ptr) : '';
}

function stopSession(): void {
  if (!ex || !session) return;
  emit(ex.tinyasr_session_finish(session), 'final');
  ex.tinyasr_session_free(session);
  session = 0;
}

async function load(msg: Extract<InMsg, { type: 'load' }>): Promise<void> {
  ex = instantiateTinyAsr(msg.wasm, () => performance.now());
  const [modelBytes, vadBytes] = await Promise.all([
    inflateIfGzip(new Uint8Array(msg.model)),
    inflateIfGzip(new Uint8Array(msg.vad)),
  ]);
  const model = copyIn(ex, modelBytes);
  const vad = copyIn(ex, vadBytes);
  const err = ex.tinyasr_alloc(ERR_CAP);
  try {
    heap(ex)[err] = 0;
    modelsPtr = ex.tinyasr_load(model.ptr, model.len, vad.ptr, vad.len, err, ERR_CAP);
    const reason = readCStr(ex, err);
    if (!modelsPtr) throw new Error(reason || 'tinyasr: could not load the model (corrupt or unsupported version?)');
  } finally {
    ex.tinyasr_dealloc(err, ERR_CAP);
    freeC(ex, model);
    freeC(ex, vad);
  }
  sessionLang = msg.lang;
  session = newSession(modelsPtr, sessionLang);
}

self.onmessage = (ev: MessageEvent<InMsg>): void => {
  const msg = ev.data;
  void (async () => {
    try {
      switch (msg.type) {
        case 'load':
          if (!ex) await load(msg);
          post({ type: 'ready' });
          break;
        case 'audio': {
          // Audio before the model finished loading is dropped here; the
          // main thread also queues feed() calls until 'ready'.
          if (!ex || !session) return;
          const pcm = msg.pcm;
          const p = ex.tinyasr_alloc(pcm.length * 4);
          try {
            new Float32Array(ex.memory.buffer, p, pcm.length).set(pcm);
            emit(ex.tinyasr_session_push(session, p, pcm.length), 'events');
          } finally {
            ex.tinyasr_dealloc(p, pcm.length * 4);
          }
          break;
        }
        case 'reset':
          stopSession();
          if (ex && modelsPtr) session = newSession(modelsPtr, sessionLang);
          post({ type: 'ready' });
          break;
        case 'finish':
          stopSession();
          break;
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  })();
};

export {};
