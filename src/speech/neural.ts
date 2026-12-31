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
import { packSpeakerId, requireFile, unpackPack } from '../models/packArchive';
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
 * Per-pack speaker pin resolution (issue #22, AC-22.7.2 + edge case 1):
 * a configured speaker index is clamped/wrapped into the loaded config's
 * speaker range (never crashes, never silently sounds like another speaker
 * unless it genuinely wraps); a pack WITHOUT a speaker config resolves to
 * undefined = the engine default, byte-for-byte the pre-#22 behavior.
 */
export function resolvePackSpeakerId(
  speakerId: number | undefined,
  numSpeakers: number | undefined,
): number | undefined {
  if (speakerId === undefined) return undefined;
  if (!numSpeakers || numSpeakers <= 0) return speakerId;
  return ((speakerId % numSpeakers) + numSpeakers) % numSpeakers;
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
      /**
       * Per-pack speaker pin (issue #22, AC-22.7.1/7.2): the speaker index a
       * multi-speaker pack is configured with, selected from its
       * speaker_id_map. Absent for single-speaker packs — the worker then
       * behaves exactly as before (engine-default speaker).
       */
      speakerId?: number;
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

/**
 * Bounded speak queue (issues #13/#19, AC-5): 1 ACTIVE line + up to
 * QUEUE_CAP - 1 pending lines (pending counts queued lines AND the queue
 * head being pre-rolled — issue #19). Overflow still evicts the OLDEST
 * pending line (latest-wins intent: the newest finalized lines survive).
 */
export const QUEUE_CAP = 5;

/**
 * Issue #24 (AC-3): dedupe-set cap. After ~1000 spoken segments the oldest
 * `spoken` ids are pruned (see markSpoken); TTS queue semantics (#13/#19)
 * are untouched.
 */
export const SPOKEN_DEDUPE_CAP = 1000;

/**
 * Eviction observability (issue #19, AC-6): every queue overflow increments
 * this exported counter (readable in tests / via a debug hook). NO
 * user-facing banner — captions remain the complete record (#13/#14
 * decision); field "skips" become measurable.
 */
export const evictionCounter = { total: 0 };

/** One eviction = counter increment + a debug-level log (no user banner). */
function logEviction(evicted: SpeakRequest, queueSize: number): void {
  evictionCounter.total += 1;
  console.debug(
    `[tts] speak-queue eviction: segment=${evicted.segmentId} queueSize=${queueSize} lang=${evicted.lang}`,
  );
}

/**
 * Worker-cache eviction observability (issue #26, AC-3): every per-variant
 * WORKER eviction (LRU overflow beyond MAX_LOADED_WORKERS or a pair-switch
 * eviction) increments this exported counter (readable in tests / via a
 * debug hook) AND emits a debug log carrying the evicted (lang, variant)
 * plus the RUNNING TOTALS — loadedWorkerCount and the estimated model
 * bytes still resident — so the next renderer OOM leaves a console trail
 * (user has "Preserve log" on; same no-user-banner decision as #19).
 * Bulk teardown via cancel()/reset() is session teardown, not memory
 * pressure: it terminates workers without logging evictions.
 */
export const workerEvictionCounter = { total: 0 };

/** One worker eviction = counter increment + a debug-level log (AC-3). */
function logWorkerEviction(key: string, loadedWorkers: number, modelBytes: number): void {
  workerEvictionCounter.total += 1;
  console.debug(
    `[tts] worker eviction: worker=${key} loadedWorkers=${loadedWorkers} modelBytes=${modelBytes}`,
  );
}

/**
 * How many loaded per-variant workers may live at once (LRU-bounded).
 * Issue #26 (AC-1): reduced 3 -> 2. Each high-tier Piper pack holds ~121 MB
 * of model bytes, so the worst case is now 2 packs ≈ 242 MB of model bytes;
 * with the 2-4x WASM arena overhead that stays under the ~1 GB renderer
 * budget, where 3 packs (~363 MB raw -> ~0.7-1.5 GB with overhead) could
 * exceed it and OOM the renderer tab.
 */
const MAX_LOADED_WORKERS = 2;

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
   * Issue #22 (AC-22.7.1): multi-speaker packs additionally carry a
   * `speakerId` — the speaker of the pack's speaker_id_map this pack is
   * pinned to (undefined = single-speaker pack, pre-#22 behavior).
   */
  loadVoice: (lang: Lang, variant: number) => Promise<{ config: PiperVoiceConfig; model: ArrayBuffer; speakerId?: number }>;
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
   * Issue #24 (AC-3): the dedupe set is bounded. One entry per spoken segment
   * would otherwise grow for the whole session; once SPOKEN_DEDUPE_CAP ids
   * are held, the OLDEST are pruned. Pruning never frees the id of a line
   * that is queued, pre-rolled, active, or otherwise still pending — recent
   * segments keep their exactly-once semantics (AC-12 dedupe unchanged).
   */
  private markSpoken(segmentId: string): void {
    this.spoken.add(segmentId);
    if (this.spoken.size <= SPOKEN_DEDUPE_CAP) return;
    const protect = new Set<string>(this.queuedIds);
    for (const q of this.queue) protect.add(q.segmentId);
    if (this.active) protect.add(this.active.req.segmentId);
    if (this.preroll) protect.add(this.preroll.req.segmentId);
    for (const oldest of this.spoken) {
      if (this.spoken.size <= SPOKEN_DEDUPE_CAP) break;
      if (protect.has(oldest)) continue;
      this.spoken.delete(oldest);
    }
  }
  /**
   * Loaded per-(lang, variant) engines (issue #13, AC-5/AC-6): bounded by
   * MAX_LOADED_WORKERS with LRU eviction; a return to an already loaded
   * variant reuses the cached worker instead of rebuilding the Piper engine.
   */
  private readonly workers = new Map<string, NeuralWorkerLike>();
  /**
   * Estimated resident model bytes per cached worker key (issue #26, AC-3):
   * the loaded voice-model byte length, captured BEFORE the buffer is
   * transferred (detached buffers report byteLength 0). Powers the running
   * `modelBytes` total in the eviction log / observability.
   */
  private readonly workerModelBytes = new Map<string, number>();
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
  /**
   * The line currently SYNTHESIZING or PLAYING (one slot). `stage` gates the
   * #19 pre-roll: only a PLAYING line lets the queue head synthesize ahead.
   */
  private active: { req: SpeakRequest; epoch: number; stage: 'synth' | 'play' } | null = null;
  /**
   * Pre-rolled NEXT line (issue #19, pre-roll depth 1): while the active
   * line plays, the queue head is already synthesizing, so the inter-line
   * gap collapses to decode+start. Its plan (variant + absolute lengthScale)
   * locks at its synthesis start (AC-4); its wav is stashed and playback
   * starts the moment the active line ends (or immediately if it ended
   * first). A pre-roll is discarded with its line on cancel (epoch, AC-3)
   * or eviction (dedupe mark freed, #13 un-poisoning).
   */
  private preroll: {
    req: SpeakRequest;
    epoch: number;
    plan: { variant: number; lengthScale: number };
    wav: ArrayBuffer | null;
  } | null = null;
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
    // Bounded queue (issues #13/#19, AC-5): at most QUEUE_CAP lines are
    // held system-wide (1 ACTIVE + QUEUE_CAP - 1 pending); pending counts
    // queued lines AND the pre-rolled queue head. The OLDEST pending line
    // is consciously skipped on overflow, so the newest finalized lines
    // always survive and latency stays bounded.
    const pending = this.queue.length + (this.preroll ? 1 : 0);
    if (pending >= QUEUE_CAP) {
      if (this.preroll) {
        // The pre-rolled line IS the oldest pending (burst overflow):
        // discard its in-flight synthesis (its wav can never play — the
        // pre-roll slot is dropped) and free its dedupe mark (issue #13
        // un-poisoning: a re-dispatch can still speak it).
        const evicted = this.preroll.req;
        this.preroll = null;
        this.spoken.delete(evicted.segmentId);
        logEviction(evicted, this.queue.length);
      } else {
        const evicted = this.queue.shift();
        if (evicted) {
          // Free the evicted id's dedupe slot (issue #13, AC-2): the line
          // was never synthesized, so a later re-dispatch of the same
          // segment must still be able to speak.
          this.queuedIds.delete(evicted.segmentId);
          logEviction(evicted, this.queue.length); // issue #19, AC-6
        }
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
    this.stopAllInFlight();
    // Terminate ALL cached workers unconditionally (issue #13, AC-10): after
    // cancel no stale engine survives — even an idle cache is dropped so the
    // next speak rebuilds from the ModelStore deterministically.
    this.disposeWorker();
  }

  /**
   * Kill everything IN FLIGHT (epoch bump, queue/pre-roll/active/sink
   * teardown) without touching the idle worker cache — the worker-disposal
   * decision belongs to the caller: cancel() terminates ALL cached workers
   * (AC-NTTS-4 / #13 AC-10), the pair-switch reset() keeps only the new
   * target language's workers (issue #26, AC-2).
   */
  private stopAllInFlight(): void {
    this.epoch++;
    this.queue.length = 0;
    this.queuedIds.clear();
    // Issue #19 (AC-3): the pre-rolled line is discarded with everything
    // else — its in-flight synthesis checks the epoch on completion, so its
    // wav can NEVER play after cancel (no ghost audio).
    this.preroll = null;
    this.sink?.stop();
    this.sink = null;
    this.active = null; // any in-flight line is dead (AC-NTTS-4)
  }

  /** Estimated model bytes resident across ALL cached workers (AC-3). */
  private residentModelBytes(): number {
    let total = 0;
    for (const bytes of this.workerModelBytes.values()) total += bytes;
    return total;
  }

  /**
   * Read-only residency stats for the #28 memory-watchdog sampler log
   * (AC-WD-2): reuses the existing `workers` map and `residentModelBytes()`
   * — no new counters, no behavior change, never mutates state.
   */
  residentStats(): { loadedWorkers: number; modelBytes: number } {
    return { loadedWorkers: this.workers.size, modelBytes: this.residentModelBytes() };
  }

  /**
   * Read-only drain state for the #28 memory watchdog (AC-WD-3): true iff a
   * line is ACTIVE (synth/play stage), a pre-roll is in flight, or the queue
   * is non-empty — exactly the condition under which a reload must NOT
   * start. Pure observation: the queue machine is never touched.
   */
  isBusy(): boolean {
    return this.active !== null || this.preroll !== null || this.queue.length > 0;
  }

  /**
   * Evict (terminate) every cached worker whose language is NOT `target`
   * (issue #26, AC-2): after a pair switch only the new target language is
   * spoken, so "target-language-only residency" — workers of the previous
   * target language (and any other language) are TERMINATED rather than
   * lingering in the LRU cache holding hundreds of MB of arena. Every
   * eviction is logged (AC-3). Intended from the pair-switch teardown path
   * (reset): in-flight state is already dead there (epoch bump + waiter
   * clear), so this only touches the idle cache.
   */
  evictExceptLang(target: Lang): void {
    for (const [key, worker] of this.workers) {
      if (key.startsWith(`${target}:`)) continue;
      this.workers.delete(key);
      this.workerModelBytes.delete(key);
      worker.terminate();
      if (this.worker === worker) this.worker = null;
      logWorkerEviction(key, this.workers.size, this.residentModelBytes());
    }
  }

  /**
   * Fresh session (pair switch): cancel + clear the dedupe set.
   * Issue #26 (AC-2): WITH a target language, the reset is a pair switch —
   * the new target's workers stay warm (target-language-only residency) and
   * every other language's workers are evicted (terminated, AC-2), instead
   * of the previous target's engines lingering in the LRU cache. WITHOUT a
   * target language the pre-#26 full teardown applies (no worker survives).
   */
  reset(keepLang?: Lang): void {
    this.stopAllInFlight();
    this.spoken.clear();
    if (keepLang === undefined) {
      this.disposeWorker();
      return;
    }
    // In-flight waits are dropped exactly as in disposeWorker (the epoch
    // bump above already invalidated every late result, AC-NTTS-4).
    this.loadWaiter = null;
    this.synthWaiters.clear();
    this.evictExceptLang(keepLang);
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
   * Advance the queue (issues #13/#19): start the next line if the active
   * slot is free, and — while a line is PLAYING — pre-roll the queue head
   * (pipelined synthesis, pre-roll depth 1) so the inter-line gap is
   * bounded by decode+start, not the next line's synthesis latency (AC-1).
   */
  private pump(): void {
    if (!this.active) {
      if (this.preroll) {
        // Promote the pre-rolled line: it keeps its OWN locked plan + epoch.
        // If its wav is already synthesized, playback starts immediately
        // (zero synth wait, AC-2); otherwise it plays as soon as the
        // in-flight synthesis lands.
        this.promotePreroll();
      } else {
        const next = this.queue.shift();
        if (next) this.startActive(next);
      }
    }
    this.maybePreroll();
  }

  /** Begin the ACTIVE line: dedupe mark + PLAN LOCK at synthesis start. */
  private startActive(req: SpeakRequest): void {
    const epoch = this.epoch;
    this.active = { req, epoch, stage: 'synth' };
    // The line has left the queue: its dedupe duty moves to the `spoken`
    // mark below. Without this delete, `queuedIds` would keep one entry per
    // spoken segment forever (issue #24 growth point) — and it would also
    // mask the spoken-set pruning protection.
    this.queuedIds.delete(req.segmentId);
    // Dedupe mark set HERE, at synthesis start (issue #13, AC-3) — never at
    // enqueue time, so queue bookkeeping can never poison a line that was
    // not actually spoken. Bounded (issue #24, AC-3).
    this.markSpoken(req.segmentId);
    // Plan lock (issue #19, AC-4): variant + absolute lengthScale (rate per
    // #18) are resolved at this line's synthesis start and carried with it —
    // a slider change or speaker re-plan afterwards never mutates this audio.
    void this.synthesizeAndPlay(req, epoch, this.voicePlan(req));
  }

  /** Synthesize the active line, then play it (errors -> fallback as today). */
  private async synthesizeAndPlay(
    req: SpeakRequest,
    myEpoch: number,
    plan: { variant: number; lengthScale: number },
  ): Promise<void> {
    try {
      const wav = await this.synthesize(req, myEpoch, plan);
      if (myEpoch !== this.epoch) return; // cancelled while synthesizing: drop
      const act = this.active;
      if (!act || act.req !== req) return; // superseded defensively
      act.stage = 'play';
      this.maybePreroll(); // playback just started: the next head may pre-roll
      await this.playAndFinish(req, wav, myEpoch);
    } catch (err) {
      if (myEpoch !== this.epoch) return; // superseded: stay silent
      this.finishActive();
      this.deps.onSynthesisError?.(err instanceof Error ? err.message : String(err), req);
    }
  }

  /**
   * Pre-roll the queue head while the active line PLAYS (issue #19, depth 1,
   * AC-1): the head leaves the queue and synthesizes ahead; its wav is
   * stashed for immediate playback when the active line ends.
   */
  private maybePreroll(): void {
    if (!this.active || this.active.stage !== 'play' || this.preroll || this.queue.length === 0) return;
    const next = this.queue.shift();
    if (!next) return;
    this.queuedIds.delete(next.segmentId);
    const epoch = this.epoch;
    // Dedupe mark at (pre-roll) synthesis start — issue #13, AC-3. Bounded
    // (issue #24, AC-3).
    this.markSpoken(next.segmentId);
    // Plan lock at pre-roll synth start (issue #19, AC-4).
    const plan = this.voicePlan(next);
    this.preroll = { req: next, epoch, plan, wav: null };
    void this.drivePreroll(next, epoch, plan);
  }

  /** Pre-roll synthesis completion: stash the wav / promote / fall back. */
  private async drivePreroll(
    req: SpeakRequest,
    myEpoch: number,
    plan: { variant: number; lengthScale: number },
  ): Promise<void> {
    try {
      const wav = await this.synthesize(req, myEpoch, plan);
      if (myEpoch !== this.epoch) return; // AC-3: cancelled — the wav NEVER plays
      if (this.preroll && this.preroll.req !== req) return; // defensive
      if (this.preroll) this.preroll.wav = wav; // stash until promotion
      const act = this.active;
      if (!act) {
        // Playback already ended: promote (plays the stashed wav now).
        this.promotePreroll();
      } else if (act.req === req) {
        // Promoted to active while still synthesizing: start playback.
        act.stage = 'play';
        this.maybePreroll();
        void this.playAndFinish(req, wav, myEpoch);
      }
      // else: an unrelated active line is still ahead — the wav stays
      // stashed for the promotion on its playback end (finishActive -> pump);
      // a DISCARDED pre-roll (evicted) finds no preroll slot and no active
      // slot of its own, so its wav is simply dropped (never played, AC-3).
    } catch (err) {
      const pre = this.preroll;
      if (!pre || pre.req !== req) return;
      this.preroll = null;
      if (myEpoch !== this.epoch) return; // superseded: stay silent
      // A FAILED PRE-ROLL must not interrupt the still-playing active line:
      // only when this line already owns the active slot (promoted) is the
      // slot freed so the queue keeps draining. Either way the failed
      // utterance falls back to Web Speech (never silently lost).
      if (this.active && this.active.req === req) this.finishActive();
      this.deps.onSynthesisError?.(err instanceof Error ? err.message : String(err), req);
    }
  }

  /** Move the (fully or partly) pre-rolled line into the active slot. */
  private promotePreroll(): void {
    const pre = this.preroll;
    if (!pre) return;
    this.preroll = null;
    this.active = { req: pre.req, epoch: pre.epoch, stage: pre.wav ? 'play' : 'synth' };
    if (pre.wav) void this.playAndFinish(pre.req, pre.wav, pre.epoch);
  }

  /**
   * Synthesize one line on its LOCKED plan (issue #19, AC-4): worker select
   * + synth post + wav wait. Throws on worker/load errors (caller -> the
   * onSynthesisError fallback); after cancel the epoch checks make this a
   * silent no-op (AC-3).
   */
  private async synthesize(
    req: SpeakRequest,
    myEpoch: number,
    plan: { variant: number; lengthScale: number },
  ): Promise<ArrayBuffer> {
    await this.ensureWorker(req.lang, plan.variant, myEpoch);
    if (myEpoch !== this.epoch) throw new Error('synthesis superseded');
    const synthId = ++this.seq;
    const worker = this.worker;
    if (!worker) throw new Error('synthesis superseded');
    const out = new Promise<ArrayBuffer>((resolve, reject) => {
      this.synthWaiters.set(synthId, { epoch: myEpoch, resolve, reject });
    });
    // Always send the ABSOLUTE per-synth length_scale (Defect 2): the
    // worker's override replaces the config value, so Speaker 1 must
    // re-assert the baseline or inherit the previous speaker's offset.
    worker.postMessage({ type: 'synth', id: synthId, text: req.text, lengthScale: plan.lengthScale });
    return out;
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
    const { config, model, speakerId } = await this.deps.loadVoice(lang, variant);
    if (myEpoch !== this.epoch) return; // cancelled while loading
    // Capture BEFORE the transfer: a detached buffer reports byteLength 0
    // (issue #26, AC-3 — the resident-bytes estimate).
    const modelBytes = model.byteLength;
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
        // Issue #22 (AC-22.7.2): the pack's configured speaker index flows to
        // the worker (used for EVERY synth on this pack); undefined for
        // single-speaker packs = exactly the pre-#22 behavior.
        speakerId,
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
    this.workerModelBytes.set(key, modelBytes);
    // Bounded cache: evict the LEAST recently used variant beyond the cap
    // (never the one just loaded — size check runs after insertion). The
    // evicted engine is TERMINATED, not just forgotten (no leaked workers).
    // Issue #26 (AC-1/AC-3): the cap is 2 (see MAX_LOADED_WORKERS) and every
    // eviction logs the evicted (lang, variant) + running totals.
    while (this.workers.size > MAX_LOADED_WORKERS) {
      const oldestKey = this.workers.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.workers.get(oldestKey);
      this.workers.delete(oldestKey);
      this.workerModelBytes.delete(oldestKey);
      oldest?.terminate();
      logWorkerEviction(oldestKey, this.workers.size, this.residentModelBytes());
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
    // Session teardown, NOT a memory-pressure eviction: nothing is logged
    // (issue #26, AC-3 scope note).
    for (const w of this.workers.values()) w.terminate();
    this.workers.clear();
    this.workerModelBytes.clear();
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
    reset(keepLang?: Lang) {
      deps.web.reset();
      // Issue #26 (AC-2): the pair switch forwards the NEW target language —
      // the neural backend then keeps only that language's workers warm
      // (target-language-only residency) and terminates the rest.
      deps.neural.reset(keepLang);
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
      // Issue #22 (AC-22.7.1): multi-speaker packs pin ONE speaker of their
      // speaker_id_map in the container header (fetch-models.mjs writes it).
      // Single-speaker packs have no pin -> speakerId undefined.
      const speakerId = packSpeakerId(container);
      // Piper's length_scale is the INVERSE of the speech rate — set it so
      // the neural voice matches the Web Speech SPEAK_RATE feel (AC-NTTS-6).
      // Per-speaker variants (issue #11) override it per synth request.
      config.inference = { ...config.inference, length_scale: resolveBaseLengthScale(options.lengthScale) };
      return { config, model: modelBytes.slice().buffer as ArrayBuffer, speakerId };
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
