/**
 * TinyASR helpers shared by the real-ASR worker (tinyasr.worker.ts) and the
 * unit tests: event mapping, word joining, gzip inflation, and the exact
 * WASM C-API surface of tinyasr (see https://github.com/dkaraush/tinyasr,
 * include/tinyasr.h — the API below mirrors the official web demo in that
 * repository's web/index.html; nothing here is guessed).
 *
 * WASM C API used (single-threaded build, `env: { now }` import):
 *   tinyasr_alloc(n) / tinyasr_dealloc(p, n)
 *   tinyasr_load(modelPtr, modelLen, vadPtr, vadLen, errPtr, errCap) -> ptr|null
 *   tinyasr_set_para(models, paraPtr, paraLen, err, errCap)            (optional)
 *   tinyasr_session_new(models, langPtr, clockFn, beam, lowCpu, err, cap)
 *   tinyasr_session_push(session, pcmPtr, numSamples)  -> JSON char*
 *   tinyasr_session_finish(session) -> JSON char*
 *   tinyasr_session_free(session), tinyasr_clock(), tinyasr_free(models)
 * Audio: mono float32, 16 kHz, [-1..1]. push/finish return a JSON array of
 * events: {"type":"commit"|"replace","words":[...]}, {"type":"partial",
 * "open":[...],"tail":[...]}, {"type":"eou","at":..,"p":..}.
 */

export interface TinyAsrWord {
  text: string;
  start?: number;
  end?: number;
  join?: boolean;
}

export type TinyAsrEvent =
  | { type: 'commit'; words: TinyAsrWord[] }
  | { type: 'replace'; words: TinyAsrWord[] }
  | { type: 'partial'; open: TinyAsrWord[]; tail?: TinyAsrWord[] }
  | { type: 'eou'; at?: number; p?: number };

/** Join tinyasr words into display text (join=true words attach without a space). */
export function wordsToText(words: TinyAsrWord[] | undefined | null): string {
  if (!words || words.length === 0) return '';
  let out = '';
  words.forEach((w, i) => {
    const text = typeof w?.text === 'string' ? w.text : '';
    if (i > 0 && !w.join && out.length > 0 && !out.endsWith('\n')) out += ' ';
    out += text;
  });
  return out.trim();
}

/** Characters that already terminate a sentence (issue #42, AC-CX-5). */
const TERMINAL_PUNCTUATION = new Set(['.', '!', '?', '…']);

/**
 * Issue #42 (AC-CX-5): minimal deterministic punctuation/casing pass on FINAL
 * text — capitalize the first word, append terminal punctuation when missing,
 * collapse whitespace runs (incl. newlines). NEVER inserts, removes or
 * reorders words, and no broader normalization. Required so "sentence" is
 * defined for the context-aware MT input: wordsToText delivers a run-on,
 * lowercase, unterminated string, which gives the MT model (and the issue #42
 * context window) no sentence-boundary signal. Applied to commit (= FINAL)
 * events only — partial (streaming) text is mapped unchanged.
 */
export function finalizeText(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const capitalized = collapsed.charAt(0).toUpperCase() + collapsed.slice(1);
  const last = capitalized.charAt(capitalized.length - 1);
  return TERMINAL_PUNCTUATION.has(last) ? capitalized : `${capitalized}.`;
}

export interface MappedPartial {
  text: string;
  /**
   * Issue #69 Part 3 (AC-ST-2, ADDITIVE): the STABLE (`open`) words only —
   * the trailing low-confidence `tail` is withheld. Present for every
   * partial mapped from a raw tinyasr `partial` event (which always
   * separates open/tail); empty string when the open part is empty (the
   * stable-tail mask then retains the previously shown stable text).
   * The worker protocol and raw event semantics are UNTOUCHED — this field
   * is derived on the main thread from the same event payload as before.
   */
  stableText: string;
}

export interface MappedFinal {
  text: string;
  /** Word timestamps in ms (session-relative), when the model reported them. */
  startMs: number | null;
  endMs: number | null;
}

export interface MappedEvents {
  partials: MappedPartial[];
  finals: MappedFinal[];
}

/**
 * Map one batch of raw tinyasr events onto the AsrEngine callback model:
 * - `partial` -> streaming hypothesis text (open + tail words, tail = trailing
 *   low-confidence context the demo renders dimmed).
 * - `commit`  -> finalized segment (replaces the open partial caption by id).
 * - `replace`  only occurs with the optional paragraph model, which we do not
 *   ship in v1 packs; ignored defensively.
 * - `eou` is end-of-turn metadata; the commit event carries the text.
 */
export function mapTinyAsrEvents(events: readonly unknown[]): MappedEvents {
  const out: MappedEvents = { partials: [], finals: [] };
  for (const raw of events) {
    const evt = raw as TinyAsrEvent;
    if (!evt || typeof evt.type !== 'string') continue;
    if (evt.type === 'partial') {
      const text = wordsToText([...(evt.open ?? []), ...(evt.tail ?? [])]);
      if (text) {
        // Issue #69 Part 3 (AC-ST-2): surface the open/tail split additively
        // (stable = the `open` words). The joined `text` is unchanged —
        // consumers without the stable-tail feature render exactly as before.
        out.partials.push({ text, stableText: wordsToText(evt.open) });
      }
    } else if (evt.type === 'commit' || evt.type === 'replace') {
      const words = evt.words ?? [];
      if (words.length === 0) continue;
      const starts = words.map((w) => w.start).filter((s): s is number => typeof s === 'number');
      const ends = words.map((w) => w.end).filter((s): s is number => typeof s === 'number');
      out.finals.push({
        // Issue #42 (AC-CX-5): finalized sentences are punctuated/cased so the
        // MT model (and the context window) sees proper sentence boundaries.
        text: finalizeText(wordsToText(words)),
        startMs: starts.length ? Math.round(Math.min(...starts) * 1000) : null,
        endMs: ends.length ? Math.round(Math.max(...ends) * 1000) : null,
      });
    }
    // 'eou': endpointing metadata only; the text arrives via commit events.
  }
  return out;
}

const GZIP_MAGIC = [0x1f, 0x8b];

/** True when the bytes look like a gzip stream (1f 8b). */
export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === GZIP_MAGIC[0] && bytes[1] === GZIP_MAGIC[1];
}

/** Inflate gzip bytes via DecompressionStream (available in workers and windows). */
export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Inflate only when the artifact is gzip-compressed (pack files may be either). */
export async function inflateIfGzip(bytes: Uint8Array): Promise<Uint8Array> {
  return isGzip(bytes) ? gunzip(bytes) : bytes;
}

/** Raw wasm-module export surface tinyasr builds rely on (for typing only). */
export interface TinyAsrExports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(n: number): number;
  tinyasr_dealloc(ptr: number, n: number): void;
  tinyasr_load(modelPtr: number, modelLen: number, vadPtr: number, vadLen: number, errPtr: number, errCap: number): number;
  tinyasr_set_para(m: number, paraPtr: number, paraLen: number, errPtr: number, errCap: number): number;
  tinyasr_free(m: number): void;
  tinyasr_session_new(m: number, langPtr: number, clock: number, beam: number, lowCpu: number, errPtr: number, errCap: number): number;
  tinyasr_session_push(session: number, pcmPtr: number, n: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
  tinyasr_clock(): number;
  tinyasr_version(): number;
}

/**
 * Instantiate the single-threaded tinyasr WASM build exactly like the official
 * web demo: env import `now` (seconds), exported linear memory.
 */
export function instantiateTinyAsr(wasmBytes: ArrayBuffer, now: () => number): TinyAsrExports {
  const module = new WebAssembly.Module(wasmBytes);
  const instance = new WebAssembly.Instance(module, { env: { now: () => now() / 1000 } });
  return instance.exports as unknown as TinyAsrExports;
}

/** Read a NUL-terminated UTF-8 string out of the wasm heap. */
export function readCStr(exports: TinyAsrExports, ptr: number): string {
  if (!ptr) return '';
  const mem = new Uint8Array(exports.memory.buffer);
  let end = ptr;
  while (end < mem.length && mem[end] !== 0) end++;
  return new TextDecoder().decode(mem.subarray(ptr, end));
}
