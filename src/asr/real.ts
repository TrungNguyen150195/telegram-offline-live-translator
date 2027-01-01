/**
 * RealAsrEngine — the real TinyASR WASM engine behind the AsrEngine
 * interface (issue #2 v1 boundary item). Runs inference in a Web Worker
 * (src/asr/tinyasr.worker.ts, bundled by Vite) and maps the tinyasr
 * streaming events onto the existing AsrCallbacks (partial -> dimmed
 * caption, commit -> final segment).
 *
 * Offline-first (AC-14): model bytes come from the ModelStore cache and are
 * handed to the worker as transferred ArrayBuffers — no model URL is used at
 * runtime. Only the tiny WASM runtime binary is a same-origin static asset.
 *
 * The worker/transport boundary is injectable (WorkerLike) so tests can drive
 * the engine headlessly with a fake worker.
 */
import type { Lang } from '../shared/types';
import { nextSegmentId, type AsrCallbacks, type AsrEngine } from './engine';
import { mapTinyAsrEvents, type TinyAsrEvent } from './tinyasr';
import { unpackPack, type UnpackedFile } from '../models/packArchive';

/** Minimal worker surface used by the engine (injectable in tests). */
export interface AsrWorkerLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<AsrWorkerOutMsg>) => void) | null;
  terminate(): void;
}

export type AsrWorkerFactory = () => AsrWorkerLike;

export type AsrWorkerOutMsg =
  | { type: 'ready' }
  | { type: 'events'; events: TinyAsrEvent[] }
  | { type: 'final'; events: TinyAsrEvent[] }
  | { type: 'error'; message: string };

interface QueuedChunk {
  samples: Float32Array;
  timestampMs: number;
}

export interface RealAsrDeps {
  /** Worker factory (Vite module worker in the app, fake worker in tests). */
  createWorker: AsrWorkerFactory;
  /** Url of the tinyasr single-thread WASM runtime (same-origin asset). */
  wasmUrl: string;
  /** Loads the pack container bytes (SHA-256 verified by ModelStore.load). */
  loadPackBytes: () => Promise<Uint8Array>;
  /** Called when the engine cannot start (missing/corrupt pack, no WASM). */
  onError?: (message: string) => void;
  now?: () => number;
}

const ASR_PACK_MODEL_FILE = 'model.tzf';
const ASR_PACK_VAD_FILE = 'vad.onnx';

export class RealAsrEngine implements AsrEngine {
  readonly language: Lang;
  private readonly cb: AsrCallbacks;
  private readonly deps: RealAsrDeps;
  private readonly worker: AsrWorkerLike;
  private readonly pending: QueuedChunk[] = [];
  private ready = false;
  private disposed = false;
  private loadStarted = false;
  private segmentId = nextSegmentId();
  private readonly now: () => number;
  /** Resolves the in-flight flush() callers when the worker's `final` reply lands. */
  private pendingFlushes: Array<() => void> = [];

  constructor(language: Lang, cb: AsrCallbacks, deps: RealAsrDeps) {
    this.language = language;
    this.cb = cb;
    this.deps = deps;
    this.now = deps.now ?? (() => performance.now());
    this.worker = deps.createWorker();
    this.worker.onmessage = (ev) => this.onWorkerMessage(ev.data);
    void this.startLoading();
  }

  private async startLoading(): Promise<void> {
    if (this.loadStarted) return;
    this.loadStarted = true;
    try {
      const [wasm, pack] = await Promise.all([
        fetch(this.deps.wasmUrl).then((res) => {
          if (!res.ok) throw new Error(`tinyasr runtime not available at ${this.deps.wasmUrl} (HTTP ${res.status})`);
          return res.arrayBuffer();
        }),
        this.deps.loadPackBytes(),
      ]);
      const files = unpackPack(pack);
      const model = pickAsrFile(files, [ASR_PACK_MODEL_FILE, 'asr.tzf'], 'TinyASR model');
      const vad = pickAsrFile(files, [ASR_PACK_VAD_FILE, 'vad.onnx.gz'], 'Silero VAD');
      if (this.disposed) return;
      const modelBuf = toArrayBuffer(model);
      const vadBuf = toArrayBuffer(vad);
      this.worker.postMessage(
        { type: 'load', wasm: wasm, model: modelBuf, vad: vadBuf, lang: this.language },
        [wasm, modelBuf, vadBuf],
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.onError?.(`Real ASR unavailable: ${message}`);
      // Surface as a final empty-ish event? No: leave captions empty; the app
      // shows the error and the mode badge. Audio feeds are dropped silently.
    }
  }

  feed(samples: Float32Array, timestampMs: number): void {
    if (this.disposed || samples.length === 0) return;
    if (!this.ready) {
      // Buffer until the model is loaded so no speech is lost; the worker
      // session only exists once 'ready' arrived.
      this.pending.push({ samples, timestampMs });
      return;
    }
    this.sendAudio(samples);
  }

  private sendAudio(samples: Float32Array): void {
    const copy = samples.slice();
    this.worker.postMessage({ type: 'audio', pcm: copy }, [copy.buffer]);
  }

  private flushPending(): void {
    while (this.pending.length > 0) {
      const chunk = this.pending.shift();
      if (chunk) this.sendAudio(chunk.samples);
    }
  }

  async reset(): Promise<void> {
    if (this.disposed) return;
    this.pending.length = 0;
    this.segmentId = nextSegmentId();
    if (this.ready) this.worker.postMessage({ type: 'reset' });
  }

  /**
   * Issue #69 Part 2 (AC-RO-4): flush the open segment via the EXISTING
   * worker `finish` protocol (no protocol change) and resolve when the
   * worker's flushed `final` reply has been mapped + dispatched to the
   * callbacks. The pipeline bounds the wait (rollover); an engine that was
   * never ready (or is already disposed) has no open segment and resolves
   * immediately. The flushed finals flow through the SAME still-wired
   * callbacks — they finalize/translate/persist/speak exactly once.
   * Concurrent flush callers share the one `finish` (all waiters resolve).
   */
  flush(): Promise<void> {
    if (this.disposed || !this.ready) return Promise.resolve();
    const done = new Promise<void>((resolve) => {
      this.pendingFlushes.push(resolve);
    });
    if (this.pendingFlushes.length === 1) this.worker.postMessage({ type: 'finish' });
    return done;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingFlushes = [];
    this.pending.length = 0;
    this.worker.onmessage = null;
    this.worker.postMessage({ type: 'finish' });
    this.worker.terminate();
  }

  private onWorkerMessage(msg: AsrWorkerOutMsg): void {
    if (this.disposed) return;
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        this.flushPending();
        break;
      case 'events':
      case 'final': {
        const mapped = mapTinyAsrEvents(msg.events);
        for (const p of mapped.partials) {
          // Issue #69 Part 3 (AC-ST-2): the stable/unstable split travels
          // ADDITIVELY — engines/consumers that ignore it are unchanged.
          this.cb.onPartial(this.segmentId, p.text, this.now(), p.stableText);
        }
        for (const f of mapped.finals) {
          // Issue #53: forwarded AS REPORTED (null when the words carried no
          // timestamps) — the pipeline's fragment-duration gate needs
          // "unknown", not a mixed-clock now() fallback.
          this.cb.onFinal(this.segmentId, f.text, f.startMs, f.endMs);
          this.segmentId = nextSegmentId();
        }
        // Issue #69 Part 2: a `final` message is the worker's reply to the
        // flush (`finish`) — release the bounded rollover wait. The flushed
        // finals above were already dispatched through the callbacks.
        if (msg.type === 'final' && this.pendingFlushes.length > 0) {
          const waiters = this.pendingFlushes;
          this.pendingFlushes = [];
          for (const resolve of waiters) resolve();
        }
        break;
      }
      case 'error':
        this.deps.onError?.(`Real ASR error: ${msg.message}`);
        break;
    }
  }
}

/** Pack files are stored under canonical names; tolerate the raw upstream names too. */
function pickAsrFile(files: readonly UnpackedFile[], names: string[], what: string): Uint8Array {
  for (const name of names) {
    const found = files.find((f) => f.name === name || f.name === `${name}.gz`);
    if (found) return found.bytes;
  }
  throw new Error(`model pack is missing the ${what} file (looked for: ${names.join(', ')})`);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Default production worker factory (Vite module-worker syntax). */
export function createTinyAsrWorker(): Worker {
  return new Worker(new URL('./tinyasr.worker.ts', import.meta.url), { type: 'module' });
}
