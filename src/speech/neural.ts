/**
 * On-device neural TTS (issue #9): Piper TTS WASM in a dedicated worker,
 * playing synthesized PCM via WebAudio. Fully offline (AC-NTTS-1):
 * voice-model bytes come ONLY from the SHA-verified ModelStore cache
 * (packs `tts-<lang>`, BTPK containers) and are handed to the worker as
 * transferred ArrayBuffers — the speak path performs ZERO network calls.
 * Only the WASM runtime bundle is a same-origin static asset (like ASR/MT).
 *
 * Routing (AC-NTTS-2): `createAdaptiveSpeaker` wraps the Web Speech speaker
 * (issue #7) and this engine — neural voice when the tts-<targetLang> pack
 * is installed, Web Speech otherwise; the check is a cheap per-speak sync
 * lookup, so switching is seamless mid-session (no reload).
 *
 * Cancellation (AC-NTTS-4): cancel() stops the audio source instantly,
 * invalidates in-flight synthesis results (epoch counter) and TERMINATES the
 * worker while anything is in flight (true abort); the worker and its loaded
 * model are lazily recreated from the cache on the next speak.
 *
 * Queue policy (documented choice): at most one ACTIVE request (synthesizing
 * or playing) + one PENDING slot. A newer finalized segment REPLACES the
 * pending slot (stale queued items are dropped, never spoken) — the user
 * always hears the latest finalized translation, and a currently-playing
 * segment is not interrupted mid-word by an older duplicate.
 *
 * The worker/audio boundaries are injectable so tests run headless with
 * fakes (same pattern as the other browser-API seams in this codebase).
 */
import type { Lang } from '../shared/types';
import { SPEAK_RATE } from './tts';
import { neuralTtsPackId } from '../models/packIds';
import { requireFile, unpackPack } from '../models/packArchive';
import type { ModelStore } from '../models/store';
import type { Speaker } from './tts';
import { assetUrl } from '../shared/assetUrl';

/**
 * Bounded per-speaker length_scale MULTIPLIERS (issue #11, AC-9): applied to
 * the base length_scale (1/SPEAK_RATE) only when the language has fewer than
 * 2 installed voice models (or when speakers wrap past the model count).
 * Speaker 1 stays at 1.0 = baseline (AC-14); Piper's length_scale is the
 * INVERSE of the rate, so >1 = slower/deeper and <1 = faster — the range
 * 0.8..1.5 stays clearly intelligible.
 */
export const PER_SPEAKER_LENGTH_SCALE = [1.0, 1.3, 0.8, 1.5];

/** Deterministic length_scale multiplier for a 1-based speaker label. */
export function speakerLengthScaleFactor(speakerId: number): number {
  return PER_SPEAKER_LENGTH_SCALE[(Math.max(1, Math.round(speakerId)) - 1) % PER_SPEAKER_LENGTH_SCALE.length];
}

/**
 * Resolve the ABSOLUTE base length_scale for one synthesis (issue #18):
 * a live getter is re-evaluated per synth (next-speak-only policy), a static
 * value / absence falls back to the pre-#18 default 1/SPEAK_RATE.
 */
function resolveBaseLengthScale(lengthScale: number | (() => number) | undefined): number {
  if (typeof lengthScale === 'function') return lengthScale();
  return lengthScale ?? 1 / SPEAK_RATE;
}

/** Files inside a tts-<lang> BTPK pack (written by scripts/fetch-models.mjs). */
export const NEURAL_TTS_MODEL_FILE = 'voice.onnx';
export const NEURAL_TTS_CONFIG_FILE = 'voice.onnx.json';

/** Subset of the Piper voice config the worker/engine rely on. */
export interface PiperVoiceConfig {
  audio: { sample_rate: number };
  inference: { noise_scale: number; length_scale: number; noise_w: number };
  [key: string]: unknown;
}

/** Minimal worker surface (injectable in tests). */
export interface NeuralWorkerLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<NeuralWorkerOutMsg>) => void) | null;
  terminate(): void;
}
export type NeuralWorkerFactory = () => NeuralWorkerLike;

export type NeuralWorkerInMsg =
  | {
      type: 'load';
      id: number;
      config: PiperVoiceConfig;
      model: ArrayBuffer;
      /** Absolute same-origin URL of the piper runtime dir (wasm + .data). */
      piperBase: string;
      /** Absolute same-origin URL of the onnxruntime wasm dir. */
      onnxBase: string;
    }
  | {
      type: 'synth';
      id: number;
      text: string;
      /**
       * Per-speak length_scale override (issue #11, AC-9): the per-speaker
       * rate/pitch variant applied for THIS synthesis when the language has
       * only one installed voice model. Absent = the config's base value.
       */
      lengthScale?: number;
    };

export type NeuralWorkerOutMsg =
  | { type: 'ready'; id: number }
  | { type: 'audio'; id: number; wav: ArrayBuffer }
  | { type: 'error'; id: number; message: string };

/** Handle for instantly stopping one playback. */
export interface NeuralAudioSink {
  stop(): void;
}

/** Injectable playback boundary (real: WebAudio; tests: recorder fake). */
export interface NeuralAudioBackend {
  play(wav: ArrayBuffer, onEnded: () => void): Promise<NeuralAudioSink>;
}

/** Real WebAudio playback: decode WAV -> BufferSource -> destination. */
export function createWebAudioBackend(
  createContext: () => AudioContext = () => new AudioContext(),
): NeuralAudioBackend {
  let ctx: AudioContext | null = null;
  return {
    async play(wav: ArrayBuffer, onEnded: () => void): Promise<NeuralAudioSink> {
      ctx ??= createContext();
      const buffer = await ctx.decodeAudioData(wav);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      let stopped = false;
      source.onended = () => {
        if (!stopped) onEnded();
      };
      source.start();
      return {
        stop() {
          stopped = true; // a cancelled playback must not trigger onEnded
          try {
            source.stop();
          } catch {
            /* already stopped */
          }
        },
      };
    },
  };
}

/** Bounded speak queue (issue #13, AC-4/AC-8): active + 2 pending lines. */
export const QUEUE_CAP = 3;

/** How many loaded per-variant workers may live at once (LRU-bounded). */
const MAX_LOADED_WORKERS = 3;

/** Stable cache key for a (language, voice variant) engine (issue #13). */
function workerCacheKey(lang: Lang, variant: number): string {
  return `${lang}:${variant}`;
}

export interface NeuralTtsDeps {
  /** Worker factory (Vite module worker in the app, fake worker in tests). */
  createWorker: NeuralWorkerFactory;
  /**
   * Loads + unpacks a tts-<lang> pack (SHA-verified by ModelStore.load).
   * `variant` (issue #11): 0 = the base `tts-<lang>` pack, n > 0 = the n-th
   * additional voice model for the language (`tts-<lang>-<n+1>`) used to
   * give distinct speakers distinct neural voices (AC-8).
   */
  loadVoice: (lang: Lang, variant: number) => Promise<{ config: PiperVoiceConfig; model: ArrayBuffer }>;
  audio: NeuralAudioBackend;
  /**
   * Called when synthesis fails (corrupt pack, worker error). Carries the
   * FAILED utterance so the caller can fall back to Web Speech for it —
   * a failed neural utterance must never be silently lost.
   */
  onSynthesisError?: (message: string, failed: SpeakRequest) => void;
  /**
   * Piper lengthScale (1 = default). Default 1/SPEAK_RATE (issue-#8 rate
   * feel, AC-NTTS-6). Issue #18: a FUNCTION is the live base rate getter —
   * re-resolved on EVERY synthesis (next-speak-only policy, AC-4/AC-6), so
   * a slider change applies to the next queued line without any worker or
   * model reload. The value is the absolute BASE length_scale (1/R); the
   * per-speaker factors stay relative multipliers of it (AC-5).
   */
  lengthScale?: number | (() => number);
  /**
   * Resolves a public/ asset path to an ABSOLUTE same-origin URL for the
   * worker. Default: assetUrl() resolved against the page location — a
   * worker cannot resolve vite's relative base ('./') itself (QA fix: the
   * built worker 404'd on './wasm/piper/piper_phonemize.wasm').
   */
  resolveAssetBase?: (path: string) => string;
}

interface SpeakRequest {
  segmentId: string;
  text: string;
  lang: Lang;
  /** Diarized 1-based speaker label (issue #11); undefined = single voice. */
  speakerId?: number;
}

interface LoadWaiter {
  id: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface SynthWaiter {
  epoch: number;
  resolve: (wav: ArrayBuffer) => void;
  reject: (err: Error) => void;
}

export class NeuralTtsSpeaker {
  private readonly deps: NeuralTtsDeps;
  /** Sync view of installed tts-<lang> packs (AC-NTTS-2 routing check). */
  /**
   * Languages whose BASE tts-<lang> pack (variant 0) is installed — the
   * neural-capable set (issue #15, AC-1): a variant-only install must NOT
   * enable the neural path (the base is the prerequisite; without it the
   * variant packs alone cannot synthesize).
   */
  private readonly installed = new Set<Lang>();
  /**
   * Installed voice-model COUNT per language (issue #11, AC-8): 1 = the base
   * tts-<lang> pack only; >1 = additional models (tts-<lang>-2, …) available
   * for distinct per-speaker neural voices.
   */
  private readonly variantCounts = new Map<Lang, number>();
  private readonly spoken = new Set<string>();
  /**
   * Loaded per-(lang, variant) engines (issue #13, AC-5/AC-6): bounded by
   * MAX_LOADED_WORKERS with LRU eviction; a return to an already loaded
   * variant reuses the cached worker instead of rebuilding the Piper engine.
   */
  private readonly workers = new Map<string, NeuralWorkerLike>();
  /**
   * Bounded FIFO speak queue (issue #13, AC-1/AC-4/AC-8): at most
   * QUEUE_CAP lines (active + pending); overflow evicts the OLDEST queued
   * line. Replaces the old cap-1 latest-wins slot, which silently dropped
   * lines whenever a burst arrived while one was already synthesizing.
   */
  private readonly queue: SpeakRequest[] = [];
  /** Segment ids currently held in `queue` (dedupe until synthesis starts). */
  private readonly queuedIds = new Set<string>();
  private worker: NeuralWorkerLike | null = null;
  private loadWaiter: LoadWaiter | null = null;
  private readonly synthWaiters = new Map<number, SynthWaiter>();
  private active: { req: SpeakRequest; epoch: number } | null = null;
  private sink: NeuralAudioSink | null = null;
  private epoch = 0;
  private seq = 0;

  constructor(deps: NeuralTtsDeps) {
    this.deps = deps;
  }

  /** Re-scan which tts-<lang> packs are installed (call after boot/downloads). */
  async refreshInstalled(listInstalledPacks: () => Promise<string[]>): Promise<void> {
    const ids = await listInstalledPacks();
    this.installed.clear();
    this.variantCounts.clear();
    const variantsByLang = new Map<Lang, Set<number>>();
    for (const id of ids) {
      const m = /^tts-([a-z]{2})(?:-(\d+))?$/.exec(id);
      if (m) {
        const lang = m[1] as Lang;
        // Suffix n = the (n+1)-th voice: tts-vi = variant 0, tts-vi-2 = 1, …
        const variant = m[2] ? parseInt(m[2], 10) - 1 : 0;
        const seen = variantsByLang.get(lang) ?? new Set<number>();
        seen.add(variant);
        variantsByLang.set(lang, seen);
      }
    }
    for (const [lang, variants] of variantsByLang) {
      // Issue #15 (AC-1): only the BASE pack (variant 0) makes the language
      // neural-capable; a variant-only install leaves canSpeak false.
      if (variants.has(0)) this.installed.add(lang);
      // The installed variants still count for voice planning (AC-3):
      // installing the base later immediately yields full per-speaker
      // distinctness with no re-download of the variants.
      this.variantCounts.set(lang, variants.size);
    }
  }

  /** Sync routing check: neural voice available for this language? (AC-NTTS-2) */
  canSpeak(lang: Lang): boolean {
    return this.installed.has(lang);
  }

  /** Number of installed voice models for the language (AC-8). */
  installedVoices(lang: Lang): number {
    return this.variantCounts.get(lang) ?? 0;
  }

  hasVoiceFor(lang: Lang): boolean {
    return this.canSpeak(lang);
  }

  /**
   * Speak one finalized translated segment (deduped by segment id — the
   * speaker label does not affect dedupe, AC-12). Latest-wins queue: a newer
   * final replaces the pending slot (AC issue #9).
   */
  speakFinalized(segmentId: string, text: string, lang: Lang, speakerId?: number): void {
    if (!text.trim() || this.spoken.has(segmentId) || this.queuedIds.has(segmentId)) return;
    this.queuedIds.add(segmentId);
    this.queue.push({ segmentId, text, lang, speakerId });
    // Bounded queue (issue #13, AC-4/AC-8): at most QUEUE_CAP lines are
    // held system-wide (1 ACTIVE + QUEUE_CAP - 1 pending) — the OLDEST
    // queued line is consciously skipped on overflow, so the newest
    // finalized lines always survive and latency stays bounded.
    if (this.queue.length >= QUEUE_CAP) {
      const evicted = this.queue.shift();
      if (evicted) {
        // Free the evicted id's dedupe slot (issue #13, AC-2): the line was
        // never synthesized, so a later re-dispatch of the same segment must
        // still be able to speak — the id must not stay marked as queued.
        this.queuedIds.delete(evicted.segmentId);
      }
    }
    void this.pump();
  }

  /**
   * Instantly stop playback + abort in-flight synthesis (AC-NTTS-4): the
   * whole queue is emptied (queued lines are NOT spoken after cancel) and
   * ALL cached per-variant workers are terminated — the next speak rebuilds
   * lazily from the ModelStore cache (AC-10).
   */
  cancel(): void {
    this.epoch++;
    this.queue.length = 0;
    this.queuedIds.clear();
    this.sink?.stop();
    this.sink = null;
    this.active = null; // any in-flight line is dead (AC-NTTS-4)
    // Terminate ALL cached workers unconditionally (issue #13, AC-10): after
    // cancel no stale engine survives — even an idle cache is dropped so the
    // next speak rebuilds from the ModelStore deterministically.
    this.disposeWorker();
  }

  /** Fresh session (pair switch): cancel + clear the dedupe set. */
  reset(): void {
    this.cancel();
    this.spoken.clear();
  }

  /**
   * Per-speaker neural voice plan (issue #11, AC-8/AC-9/AC-14): pick the
   * voice-model variant and the per-synth length_scale for this request.
   * The lengthScale is ALWAYS an absolute value (QA loop 1, Defect 2: the
   * worker's per-synth override replaces the config value, so omitting it
   * for Speaker 1 would let a previous speaker's offset stick). Speaker 1
   * (or no label) = baseline: variant 0 and exactly the base length_scale
   * (1/SPEAK_RATE) — the issue-#8 rate feel is unchanged.
   */
  private voicePlan(req: SpeakRequest): { variant: number; lengthScale: number } {
    // Issue #18: the base is re-resolved on EVERY synthesis, so the next
    // queued line picks up the current user rate R (absolute 1/R); the
    // per-speaker multipliers below stay relative to it (AC-4/AC-5).
    const base = resolveBaseLengthScale(this.deps.lengthScale);
    const sid = req.speakerId;
    if (sid === undefined || sid <= 1) return { variant: 0, lengthScale: base };
    const voices = this.variantCounts.get(req.lang) ?? 0;
    if (voices < 2) {
      // Single model: distinguish speakers by bounded length_scale offsets.
      return { variant: 0, lengthScale: base * speakerLengthScaleFactor(sid) };
    }
    const variant = (sid - 1) % voices; // distinct model per speaker, wrapping
    return {
      variant,
      // Wrapped speakers share a model: add a bounded rate offset on top.
      lengthScale: sid - 1 >= voices ? base * speakerLengthScaleFactor(sid) : base,
    };
  }

  /**
   * Advance the queue: speak the next queued line, if any (issue #13).
   * Sequential by design — one ACTIVE synthesis/playback at a time, in
   * finalization order (FIFO, AC-8).
   */
  private pump(): void {
    if (this.active) return;
    const next = this.queue.shift();
    if (!next) return;
    this.queuedIds.delete(next.segmentId);
    void this.run(next);
  }

  private async run(req: SpeakRequest): Promise<void> {
    const myEpoch = this.epoch;
    this.active = { req, epoch: myEpoch };
    // Dedupe mark set HERE, at synthesis start (issue #13, AC-3) — never at
    // enqueue time, so queue bookkeeping can never poison a line that was
    // not actually spoken.
    this.spoken.add(req.segmentId);
    try {
      const { variant, lengthScale } = this.voicePlan(req);
      await this.ensureWorker(req.lang, variant, myEpoch);
      if (myEpoch !== this.epoch) return;
      const synthId = ++this.seq;
      const worker = this.worker;
      if (!worker) return;
      const out = new Promise<ArrayBuffer>((resolve, reject) => {
        this.synthWaiters.set(synthId, { epoch: myEpoch, resolve, reject });
      });
      // Always send the ABSOLUTE per-synth length_scale (Defect 2): the
      // worker's override replaces the config value, so Speaker 1 must
      // re-assert the baseline or inherit the previous speaker's offset.
      worker.postMessage({ type: 'synth', id: synthId, text: req.text, lengthScale });
      const wav = await out;
      if (myEpoch !== this.epoch) return; // cancelled while synthesizing: drop
      await this.playAndFinish(req, wav, myEpoch);
    } catch (err) {
      if (myEpoch !== this.epoch) return; // superseded: stay silent
      this.finishActive();
      this.deps.onSynthesisError?.(err instanceof Error ? err.message : String(err), req);
    }
  }

  private async playAndFinish(req: SpeakRequest, wav: ArrayBuffer, myEpoch: number): Promise<void> {
    try {
      const sink = await this.deps.audio.play(wav, () => this.onPlaybackEnded(myEpoch));
      if (myEpoch !== this.epoch) {
        sink.stop(); // cancelled between synth and play
        return;
      }
      this.sink = sink;
    } catch (err) {
      if (myEpoch !== this.epoch) return;
      this.deps.onSynthesisError?.(err instanceof Error ? err.message : String(err), req);
      this.onPlaybackEnded(myEpoch);
    }
  }

  private onPlaybackEnded(myEpoch: number): void {
    if (myEpoch !== this.epoch) return; // cancelled: never advance the queue
    this.sink = null;
    this.finishActive();
  }

  /** Drop the finished line's active slot and continue with the queue. */
  private finishActive(): void {
    this.active = null;
    this.pump();
  }

  /**
   * Reuse or build the worker for this (language, voice variant) — issue #13
   * (AC-5/AC-6): a variant already loaded this session is REUSED with zero
   * ModelStore re-read and zero engine rebuild, so alternating speakers no
   * longer reload the Piper engine per line. The loaded workers live in a
   * bounded LRU-style cache (MAX_LOADED_WORKERS; the least recently used is
   * terminated when the bound is exceeded, never leaked).
   */
  private async ensureWorker(lang: Lang, variant: number, myEpoch: number): Promise<void> {
    const key = workerCacheKey(lang, variant);
    const cached = this.workers.get(key);
    if (cached) {
      this.worker = cached; // reuse: no dispose, no reload (AC-5)
      // Refresh recency so LRU eviction never drops a hot variant.
      this.workers.delete(key);
      this.workers.set(key, cached);
      return;
    }
    const { config, model } = await this.deps.loadVoice(lang, variant);
    if (myEpoch !== this.epoch) return; // cancelled while loading
    const worker = this.deps.createWorker();
    this.worker = worker;
    const loadId = ++this.seq;
    const ready = new Promise<void>((resolve, reject) => {
      this.loadWaiter = { id: loadId, resolve, reject };
    });
    worker.onmessage = (ev: MessageEvent<NeuralWorkerOutMsg>) => this.onWorkerMessage(ev.data);
    const resolveBase = this.deps.resolveAssetBase ?? defaultResolveAssetBase;
    worker.postMessage(
      {
        type: 'load',
        id: loadId,
        config,
        model,
        // Issue #16 (AC-1/AC-7): the worker prefixes its error messages with
        // this so the App banner / QA logs identify WHICH voice failed.
        packId: `tts-${lang}-${variant}`.replace('-0', ''),
        piperBase: resolveBase('wasm/piper/'),
        onnxBase: resolveBase('wasm/piper/onnx/'),
      },
      [model],
    );
    await ready;
    // Registered only once fully loaded: a cached entry is always usable.
    this.workers.set(key, worker);
    // Bounded cache: evict the LEAST recently used variant beyond the cap
    // (never the one just loaded — size check runs after insertion). The
    // evicted engine is TERMINATED, not just forgotten (no leaked workers).
    while (this.workers.size > MAX_LOADED_WORKERS) {
      const oldestKey = this.workers.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.workers.get(oldestKey);
      this.workers.delete(oldestKey);
      oldest?.terminate();
    }
  }

  private onWorkerMessage(msg: NeuralWorkerOutMsg): void {
    if (msg.type === 'ready') {
      if (this.loadWaiter && msg.id === this.loadWaiter.id) {
        const { resolve } = this.loadWaiter;
        this.loadWaiter = null;
        resolve();
      }
      return;
    }
    if (msg.type === 'audio') {
      const synth = this.synthWaiters.get(msg.id);
      if (synth) {
        this.synthWaiters.delete(msg.id);
        synth.resolve(msg.wav);
      }
      return;
    }
    if (msg.type === 'error') {
      const synth = this.synthWaiters.get(msg.id);
      if (synth) {
        this.synthWaiters.delete(msg.id);
        synth.reject(new Error(msg.message));
        return;
      }
      if (this.loadWaiter && msg.id === this.loadWaiter.id) {
        const { reject } = this.loadWaiter;
        this.loadWaiter = null;
        reject(new Error(msg.message));
      }
    }
  }

  private disposeWorker(): void {
    // Terminate EVERYTHING cached (issue #13, AC-10): after cancel no stale
    // engine survives; the next speak rebuilds lazily from the ModelStore.
    for (const w of this.workers.values()) w.terminate();
    this.workers.clear();
    this.worker = null;
    this.loadWaiter = null;
    this.synthWaiters.clear();
  }
}

// ---------------------------------------------------------------------------
// Facade: neural voice when the pack is installed, Web Speech otherwise.
// ---------------------------------------------------------------------------

export interface AdaptiveSpeakerDeps {
  /** Existing Web Speech speaker (issue #7) — also the persistence owner. */
  web: Speaker;
  neural: NeuralTtsSpeaker;
  /** Fired (once per language) when TTS is on but the neural pack is missing (AC-NTTS-2). */
  onNeuralMissing?: (lang: Lang) => void;
}

/**
 * Speaker facade (AC-NTTS-2): per-speak routing between the neural Piper
 * voice and the Web Speech fallback. `enabled` + persistence live in the
 * Web Speech speaker (single `speech.v1` key, AC-TTS-1/AC-NTTS-6 semantics
 * unchanged); the neural path is purely a higher-quality backend.
 */
export function createAdaptiveSpeaker(deps: AdaptiveSpeakerDeps): Speaker {
  const offered = new Set<Lang>();
  return {
    get enabled() {
      return deps.web.enabled;
    },
    setEnabled(on: boolean) {
      deps.web.setEnabled(on);
      // QA defect D1 (issue #9): parity with the Web Speech speaker, which
      // cancels in-flight speech on toggle-off — the neural backend must
      // stop playing/synthesizing too (AC-NTTS-4).
      if (!on) deps.neural.cancel();
    },
    hasVoiceFor(lang: Lang): boolean {
      return deps.neural.canSpeak(lang) || deps.web.hasVoiceFor(lang);
    },
    reset() {
      deps.web.reset();
      deps.neural.reset();
    },
    cancel() {
      deps.web.cancel();
      deps.neural.cancel();
    },
    speakFinalized(segmentId: string, text: string, lang: Lang, speakerId?: number): void {
      if (!deps.web.enabled) return;
      if (deps.neural.canSpeak(lang)) {
        // Issue #11: the diarized speaker label flows through to the neural
        // path (per-speaker model / length_scale) — zero network either way.
        deps.neural.speakFinalized(segmentId, text, lang, speakerId);
        return;
      }
      if (!offered.has(lang)) {
        offered.add(lang);
        deps.onNeuralMissing?.(lang);
      }
      deps.web.speakFinalized(segmentId, text, lang, speakerId);
    },
  };
}

// ---------------------------------------------------------------------------
// App wiring: real boundaries + ModelStore-backed voice loading.
// ---------------------------------------------------------------------------

export interface NeuralTtsOptions {
  store: ModelStore;
  onSynthesisError?: (message: string, failed: { segmentId: string; text: string; lang: Lang }) => void;
  /** Injectable for tests; defaults to the Vite module worker. */
  createWorker?: NeuralWorkerFactory;
  audio?: NeuralAudioBackend;
  /**
   * Piper lengthScale override (default 1/SPEAK_RATE, AC-NTTS-6). Issue #18:
   * may be a live getter (re-evaluated per synthesis AND per voice load;
   * the per-synth absolute override is authoritative, so a rate change never
   * requires a worker/model reload — AC-4/AC-6).
   */
  lengthScale?: number | (() => number);
}

/**
 * Build the production NeuralTtsSpeaker: voice bytes from ModelStore.load
 * (SHA-verified on every read, AC-NTTS-1), BTPK-unpacked, with the rate
 * applied via the piper config (length_scale = 1/rate) before the bytes are
 * transferred to the worker.
 */
export function createNeuralTtsSpeaker(options: NeuralTtsOptions): NeuralTtsSpeaker {
  return new NeuralTtsSpeaker({
    createWorker: options.createWorker ?? createNeuralTtsWorker,
    audio: options.audio ?? createWebAudioBackend(),
    onSynthesisError: options.onSynthesisError,
    lengthScale: options.lengthScale,
    loadVoice: async (lang, variant) => {
      const packId = neuralTtsPackId(lang, variant);
      const container = await options.store.load(packId);
      if (!container) throw new Error(`Neural voice pack '${packId}' is not installed`);
      const files = unpackPack(container);
      const configBytes = requireFile(files, NEURAL_TTS_CONFIG_FILE, packId);
      const modelBytes = requireFile(files, NEURAL_TTS_MODEL_FILE, packId);
      const config = JSON.parse(new TextDecoder().decode(configBytes)) as PiperVoiceConfig;
      // Piper's length_scale is the INVERSE of the speech rate — set it so
      // the neural voice matches the Web Speech SPEAK_RATE feel (AC-NTTS-6).
      // Per-speaker variants (issue #11) override it per synth request.
      config.inference = { ...config.inference, length_scale: resolveBaseLengthScale(options.lengthScale) };
      return { config, model: modelBytes.slice().buffer as ArrayBuffer };
    },
  });
}

/**
 * Resolve a public/ asset path to an absolute URL against the page location
 * (works at the server root AND on GitHub Pages subpaths). Falls back to the
 * plain assetUrl value when no DOM location exists (tests).
 */
function defaultResolveAssetBase(path: string): string {
  const href = (globalThis as { location?: { href: string } }).location?.href;
  return href ? new URL(assetUrl(path), href).href : assetUrl(path);
}

/** Vite module-worker factory (same pattern as createTinyAsrWorker). */
export function createNeuralTtsWorker(): Worker {
  return new Worker(new URL('./neural.worker.ts', import.meta.url), { type: 'module' });
}
