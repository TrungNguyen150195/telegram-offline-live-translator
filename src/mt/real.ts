/**
 * BergamotMtEngine — the real Bergamot/Marian WASM translation engine behind
 * the existing MtEngine interface (issue #2 v1 boundary item).
 *
 * - The WASM runtime (glue JS + WASM binary from @browsermt/bergamot-translator)
 *   is loaded ONCE per engine, inside a classic worker (public/bergamot/
 *   bergamot-worker.js — importScripts is a classic-worker primitive).
 * - loadPair() loads every direction required by the pair (1 direct or the
 *   2 pivot legs) from the ModelStore cache and hands the unpacked files to
 *   the worker as transferred ArrayBuffers — fully offline (AC-14).
 * - translate() performs exactly ONE direct pass for the given from/to; the
 *   existing PivotTranslator orchestrates the de<->vi English pivot.
 *
 * The worker transport is injectable (MtWorkerLike) so tests drive the engine
 * headless with a fake worker.
 */
import { AppError, ErrorCode } from '../shared/errors';
import type { Lang, LangPair } from '../shared/types';
import { requiredPackIds } from '../models/packIds';
import { requireFile, unpackPack } from '../models/packArchive';
import type { MtEngine } from './translator';

export interface MtWorkerLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<MtWorkerOutMsg>) => void) | null;
  terminate(): void;
}

export type MtWorkerFactory = () => MtWorkerLike;

export type MtWorkerOutMsg =
  | { type: 'ready' }
  | { type: 'loaded'; key: string }
  | { type: 'result'; text: string }
  | { type: 'error'; message: string };

export interface BergamotDeps {
  /** Worker factory (static classic worker in the app, fake in tests). */
  createWorker: MtWorkerFactory;
  /** Same-origin URL of the emscripten glue JS (@browsermt/bergamot-translator). */
  glueUrl: string;
  /** Same-origin URL of the bergamot WASM binary. */
  wasmUrl: string;
  /** Loads a pack container's bytes from the model cache (SHA-256 verified). */
  loadPackBytes: (packId: string) => Promise<Uint8Array | undefined>;
}

interface PendingCall {
  resolve: (value: MtWorkerOutMsg) => void;
  reject: (err: Error) => void;
}

const MT_FILES = { model: 'model.bin', lex: 'lex.bin', vocab: 'vocab.spm' } as const;

export class BergamotMtEngine implements MtEngine {
  private readonly deps: BergamotDeps;
  private worker: MtWorkerLike | null = null;
  private serial = 0;
  private readonly pending = new Map<number, PendingCall>();
  private readonly loaded = new Set<string>();
  private initPromise: Promise<void> | null = null;

  constructor(deps: BergamotDeps) {
    this.deps = deps;
  }

  /** Boots the worker once; subsequent calls reuse it. */
  private ensureWorker(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const worker = this.deps.createWorker();
      worker.onmessage = (ev: MessageEvent<MtWorkerOutMsg>) => this.onWorkerMessage(ev.data);
      this.worker = worker;
      const ready = this.call('init', { glueUrl: this.deps.glueUrl, wasmUrl: this.deps.wasmUrl });
      await ready;
    })().catch((err) => {
      // Allow a retry on the next call after a failed boot.
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  private call(type: string, payload: Record<string, unknown>, transfer: Transferable[] = []): Promise<MtWorkerOutMsg> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('Bergamot worker not started'));
    const id = ++this.serial;
    return new Promise<MtWorkerOutMsg>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ ...payload, type, id }, transfer);
    });
  }

  private onWorkerMessage(msg: MtWorkerOutMsg & { id?: number }): void {
    const pending = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
    if (msg.type === 'error') {
      const err = new Error(msg.message);
      if (pending) {
        this.pending.delete(msg.id!);
        pending.reject(err);
      } else {
        this.initPromise = null; // worker-level failure: allow a fresh boot
        console.error('Bergamot worker error:', msg.message);
      }
      return;
    }
    if (!pending) return;
    this.pending.delete(msg.id!);
    pending.resolve(msg);
  }

  /** Load every bergamot pack required by the pair (direct or pivot legs). */
  async loadPair(pair: LangPair): Promise<void> {
    await this.ensureWorker();
    const ids = requiredPackIds(pair).filter((id) => id.startsWith('bergamot-'));
    for (const id of ids) {
      const [pairFrom, pairTo] = parsePairId(id);
      const dirKey = `${pairFrom}->${pairTo}`;
      if (this.loaded.has(dirKey)) continue;
      const container = await this.deps.loadPackBytes(id);
      if (!container) {
        throw new AppError(
          ErrorCode.ModelNotInstalled,
          `Translation model pack '${id}' is not installed. Reconnect once so it can download, or clear and reinstall the models.`,
          true,
        );
      }
      const files = unpackPack(container);
      const model = toBuffer(requireFile(files, MT_FILES.model, id));
      const lex = toBuffer(requireFile(files, MT_FILES.lex, id));
      const vocab = requireFile(files, MT_FILES.vocab, id);
      const key = dirKey;
      const vocabBuf = toBuffer(vocab);
      await this.call(
        'load',
        { key, model, lex, vocab: vocabBuf },
        [model, lex, vocabBuf],
      );
      this.loaded.add(key);
    }
  }

  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    await this.ensureWorker();
    const key = `${from}->${to}`;
    if (!this.loaded.has(key)) {
      // translate() is one pass; the caller (PivotTranslator/pipeline) is
      // responsible for loadPair before translating.
      throw new AppError(
        ErrorCode.ModelNotInstalled,
        `Translation model for ${key} is not loaded — call loadPair('${from}->${to}') first`,
        false,
      );
    }
    const res = await this.call('translate', { key, text });
    if (res.type !== 'result') throw new Error('unexpected bergamot worker response');
    return res.text;
  }

  dispose(): void {
    for (const p of this.pending.values()) p.reject(new Error('Bergamot engine disposed'));
    this.pending.clear();
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.terminate();
      this.worker = null;
    }
    this.initPromise = null;
    this.loaded.clear();
  }
}

/** 'bergamot-de-en' -> ['de', 'en'] */
function parsePairId(id: string): [Lang, Lang] {
  const parts = id.slice('bergamot-'.length).split('-');
  return [parts[0] as Lang, parts[1] as Lang];
}

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
