/**
 * Streaming pipeline wiring: mic PCM -> ASR engine -> captions -> MT.
 * Each engine instance is bound to the (pair, generation) it was created for;
 * events arriving after a language switch are dropped (AC-8).
 */
import type { PcmChunk } from '../audio/capture';
import type { AsrCallbacks, AsrEngine } from './engine';
import type { LatencyRecorder } from '../shared/latency';
import type { LangPair } from '../shared/types';
import { parsePair } from '../shared/languages';
import {
  buildContextAwareMtInput,
  selectContextWithinBudget,
  stripContextTranslation,
  toSentenceLine,
  CONTEXT_WINDOW_MAX,
} from '../mt/context';
import { translateWithTimings, type MtEngine } from '../mt/translator';
import { reduceSession, capCaptionWindow, type SessionState, type SessionAction } from '../session/sessionStore';
import type { Caption } from '../shared/types';
import {
  isFragmentSegment,
  segmentDurationMs,
  FRAGMENT_BUFFER_MAX_CHARS,
  FRAGMENT_BUFFER_MAX_COUNT,
  FRAGMENT_FLUSH_SILENCE_MS,
} from './fragmentPolicy';
import { isFragmentMergeEnabled } from './fragmentFlag';
import { isAsrRolloverEnabled } from './rolloverFlag';
import { isStableTailEnabled } from './stableTailFlag';
import { diagLog } from '../shared/diag';

export interface PipelineDeps {
  /** Factory must wire the callbacks into the engine. */
  getAsrEngine: (pair: LangPair, generation: number, callbacks: AsrCallbacks) => AsrEngine;
  getMtEngine: (pair: LangPair) => Promise<MtEngine>;
  latency: LatencyRecorder;
  onState: (state: SessionState) => void;
  /**
   * MT failures (engine errors, hangs surfaced by the timeout guard) are
   * reported so the UI can show a visible, dismissible banner — a hung or
   * failed translation must never be silent.
   */
  onTranslationError?: (message: string) => void;
  /** MT timeout guard (ms); a hung MT engine degrades to a visible error. */
  mtTimeoutMs?: number;
  /**
   * A finalized segment's translation landed (AC-TTS-2 hook: spoken exactly
   * once by the TTS speaker). Never called for partials, and never for
   * stale (post-switch) segments.
   */
  onTranslated?: (
    segmentId: string,
    translatedText: string,
    pair: LangPair,
    /** Finalized source text — used by the app to persist the transcript. */
    sourceText?: string,
  ) => void;
  /**
   * Issue #24 (AC-2): captions restored from persisted transcripts at
   * boot/session start. Capped to the most recent CAPTION_WINDOW_CAP by the
   * session store; the full history stays in storage.
   */
  initialCaptions?: Caption[];
  /**
   * Pair the pipeline starts in. MUST be the user's currently selected pair —
   * a pre-Start selection never goes through switchPair, so without this the
   * pipeline would silently default to 'de->en' (translations targeting the
   * wrong language). Defaults to 'de->en' for backwards compatibility.
   */
  initialPair?: LangPair;
  /**
   * Min interval between provisional (streaming) translations of one segment
   * (issue #8, AC-PT-1). Default PROVISIONAL_THROTTLE_MS.
   */
  provisionalThrottleMs?: number;
  /** Injectable clock for the provisional throttle (tests). */
  now?: () => number;
  /**
   * Issue #53 (AC-FRAG-11) explicit policy override: when provided it wins
   * over the kill-switch flag (headless tests pin the policy deterministically);
   * when absent the flag decides (isFragmentMergeEnabled — build default +
   * localStorage override). With the policy OFF the FINAL handling below is
   * byte-identical to the pre-#53 behavior.
   */
  fragmentPolicy?: boolean;
  /**
   * Issue #53 (AC-FRAG-5) injectable silence-flush bound; default
   * FRAGMENT_FLUSH_SILENCE_MS (OQ-2 confirmed 10 s).
   */
  fragmentFlushSilenceMs?: number;
  /**
   * Issue #69 Part 2 (AC-RO-1) explicit policy override for the silent ASR
   * rollover: when provided it wins over the kill-switch flag (headless
   * tests pin the policy deterministically); when absent the flag decides
   * (isAsrRolloverEnabled — build default + localStorage override, DEFAULT
   * OFF at merge). With the policy OFF NO rollover timer is armed and every
   * code path is byte-identical to the pre-#69 behavior.
   */
  rollover?: boolean;
  /**
   * Issue #69 (AC-RO-2) injectable rollover period; default
   * ROLLOVER_INTERVAL_MS (600 000 ms ≈ 10 min per the issue).
   */
  rolloverIntervalMs?: number;
  /**
   * Issue #69 (AC-RO-4) injectable bounded wait for the old engine's
   * finish-flush during a rollover; default ROLLOVER_FLUSH_TIMEOUT_MS.
   */
  rolloverFlushTimeoutMs?: number;
  /**
   * AC-RO-12a: deadline (ms) for the swapped-in engine's FIRST FINAL (or
   * first PARTIAL — both prove the engine is producing recognition output)
   * after a rollover; default ROLLOVER_HEALTH_WINDOW_MS (10 000 ms).
   */
  rolloverHealthWindowMs?: number;
  /**
   * AC-RO-12b: recovery retries when the health window elapses without
   * output; default ROLLOVER_RECOVERY_RETRIES (2). Retries exhausted falls
   * back to a fresh old-engine-type instance (Q3: keep recording, fail loud).
   */
  rolloverRecoveryRetries?: number;
  /**
   * #75 rework 1: delay (ms) between recovery attempts (default
   * ROLLOVER_RECOVERY_BACKOFF_MS = 2 000) — an immediate re-init under
   * memory pressure fails repeatedly on device.
   */
  rolloverRecoveryBackoffMs?: number;
  /**
   * AC-RO-14: watchdog threshold (ms) of consecutive audio time without a
   * FINAL while recording; default FINAL_WATCHDOG_SILENCE_MS (30 000 ms).
   * The watchdog is armed ONLY while the rollover flag is ON.
   */
  finalWatchdogSilenceMs?: number;
  /**
   * Issue #69 Part 3 (AC-ST-1) explicit policy override for the
   * stable-tail partial mask: when provided it wins over the kill-switch
   * flag (headless tests pin the policy deterministically); when absent
   * the flag decides (isStableTailEnabled — DEFAULT OFF at merge). With
   * the policy OFF partial rendering is byte-identical to pre-#69.
   */
  stableTail?: boolean;
}

/** Generous MT timeout: a hung promise cannot be caught, only raced. */
export const MT_TIMEOUT_MS = 30_000;

/** Min interval between provisional translations of one segment (issue #8). */
export const PROVISIONAL_THROTTLE_MS = 700;

/** Min char-length growth for a partial change to count as "material". */
const PROVISIONAL_MIN_LENGTH_DELTA = 8;

/**
 * Issue #69 (AC-RO-2): silent ASR rollover period (~10 min per the issue)
 * and bounded finish-flush wait (AC-RO-4). Both injectable via deps.
 */
export const ROLLOVER_INTERVAL_MS = import.meta.env.VITE_ROLLOVER_INTERVAL_MS
  ? Number(import.meta.env.VITE_ROLLOVER_INTERVAL_MS)
  : 600_000; // TEMP instrumented: env-overridable for the device A/B experiment
export const ROLLOVER_FLUSH_TIMEOUT_MS = 2_000;

/**
 * AC-RO-12a: deadline for a freshly swapped-in engine to prove productivity
 * (first FINAL or first PARTIAL). Injectable via deps.rolloverHealthWindowMs.
 */
export const ROLLOVER_HEALTH_WINDOW_MS = 10_000;

/**
 * AC-RO-12b: how many times the pipeline retries new-engine creation when the
 * swapped-in engine misses its health window. After the retries are exhausted
 * the pipeline falls back to a fresh instance of the OLD (known-good) engine
 * type — never left without a wired engine while phase === 'recording'.
 */
export const ROLLOVER_RECOVERY_RETRIES = 2;

/**
 * AC-RO-14: consecutive-audio-seconds-without-a-FINAL threshold for the
 * FINAL-production watchdog (armed ONLY while the rollover flag is ON).
 * Injectable via deps.finalWatchdogSilenceMs.
 */
export const FINAL_WATCHDOG_SILENCE_MS = 30_000;

/**
 * AC-RO-11b: the un-finalized window is retained per (pair, generation) and
 * re-fed into the replacement engine after a swap so that exactly ONE FINAL
 * eventually covers it. Capped to ROLLOVER_REFEED_WINDOW_MS of chunk
 * timestamps; the oldest chunks beyond the cap are dropped fail-loud
 * (`pipeline: rollover window-cap drop` diag lines).
 */
export const ROLLOVER_REFEED_WINDOW_MS = 120_000;

/**
 * #75 rework 1: delay between recovery attempts — immediate re-init under
 * memory pressure fails repeatedly (measured: every init hung back-to-back).
 * Injectable via deps.rolloverRecoveryBackoffMs.
 */
export const ROLLOVER_RECOVERY_BACKOFF_MS = 2_000;

/**
 * Issue #24: per-segment bookkeeping caps. A multi-hour session must not
 * grow these maps/sets without bound; the OLDEST entries are evicted
 * oldest-first once the cap is exceeded. Segment ids are never revisited
 * after ~500 newer segments, so eviction is invisible to live behavior.
 */
export const PIPELINE_BOOKKEEPING_CAP = 500;

/** Evict the oldest entries of a Set (insertion order) down to `cap`. */
function pruneSetOldest(set: Set<string>, cap: number): void {
  while (set.size > cap) {
    const oldest = set.keys().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}

/**
 * A partial change is "material" (worth an MT pass) when it adds words or
 * grows by a meaningful length — trailing spaces/punctuation ticks and
 * sub-word ticks do not burn MT passes (AC-PT-1).
 */
export function isMaterialPartialChange(prev: string | null | undefined, next: string): boolean {
  const p = prev?.trim() ?? '';
  const n = next.trim();
  if (!n) return false;
  if (!p) return true;
  if (n.split(/\s+/).length > p.split(/\s+/).length) return true;
  return n.length - p.length >= PROVISIONAL_MIN_LENGTH_DELTA;
}

/** Per-segment provisional-translation bookkeeping (issue #8). */
interface ProvisionalState {
  lastDispatchedAt: number;
  /** Text the last provisional MT was scheduled for (material-change gate). */
  lastScheduledText: string | null;
  inFlight: boolean;
  /** A newer partial arrived while the MT pass was in flight. */
  dirty: boolean;
  pendingText: string | null;
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export class AsrPipeline {
  private state: SessionState;
  private engine: AsrEngine | null = null;
  private stopped = true;
  private readonly provisional = new Map<string, ProvisionalState>();
  /** Segments whose FINAL has dispatched: their provisional results are dead. */
  private readonly finalizedSegments = new Set<string>();
  /**
   * Issue #42 (AC-CX-1/3): the last finalized source-language sentences
   * (oldest-first, capped at CONTEXT_WINDOW_MAX) fed back as MT context.
   * Bounded by the constant cap + char budget — a multi-hour session stays O(1).
   */
  private readonly contextBuffer: string[] = [];

  /**
   * Issue #53 (AC-FRAG-2/4): sub-threshold finalized segments awaiting a merge
   * with the NEXT finalized segment (oldest-first). NEVER translated solo;
   * bounded by FRAGMENT_BUFFER_MAX_COUNT / FRAGMENT_BUFFER_MAX_CHARS (the cap
   * overflow flushes best-effort — a multi-hour session stays O(1)); cleared
   * by resetEphemeralState (stop/switch/dispose per AC-FRAG-6), retained on
   * pause/resume (AC-CX-10 parity).
   */
  private fragmentBuffer: Array<{ id: string; text: string }> = [];
  /** Single reset-on-event silence timer (AC-FRAG-5) — never accumulated. */
  private fragmentFlushTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Issue #69 Part 2 (AC-RO-2): the SINGLE rollover timer — armed while the
   * flag is ON and the phase is `recording`, suspended by pause, re-armed on
   * resume, cleared by stop/dispose, never accumulated. `rolloverInFlight`
   * suppresses re-entry while a rollover is swapping engines.
   */
  private rolloverTimer: ReturnType<typeof setInterval> | null = null;
  private rolloverInFlight = false;
  private dbgChunkCount = 0;

  /**
   * AC-RO-11b: the un-finalized window — every audio chunk fed to the CURRENT
   * engine since its last FINAL (tracked only while the rollover flag is ON).
   * On a swap the whole window is re-fed into the replacement engine so
   * exactly ONE FINAL eventually covers it (zero silent abandonment, zero
   * loss); bounded by ROLLOVER_REFEED_WINDOW_MS (fail-loud cap drop).
   */
  private rolloverWindow: PcmChunk[] = [];
  /** AC-RO-11c: chunks dropped by the re-feed window cap (fail-loud diag). */
  private rolloverWindowDropped = 0;

  /**
   * AC-RO-12: first-output health check for the freshly swapped-in engine —
   * SINGLE deadline timer (never accumulated), cleared by stop/pair-switch/
   * pause/dispose and by a productive engine.
   */
  private healthTimer: ReturnType<typeof setTimeout> | null = null;
  private healthEngine: AsrEngine | null = null;
  /** Engines created for the current (pair, generation): 1 = the swap engine. */
  private healthAttempt = 0;
  /** Any engine output (partial or final) since the last swap marks health. */
  private healthProductive = false;

  /**
   * AC-RO-14: FINAL-production watchdog — counts consecutive audio seconds
   * without a FINAL while the rollover flag is ON (any engine); armed with
   * the rollover timer, cleared by stop/pause/dispose. Flag OFF: no timer.
   */
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogLastFinalAt = 0;
  private watchdogNoFinalCount = 0;
  /** Rollover swap timestamp for the first-FINAL latency diag (AC-RO-13). */
  private rolloverSwappedAt = 0;
  private rolloverFirstFinalLogged = false;

  constructor(private readonly deps: PipelineDeps) {
    // Honor the caller's (user's) pre-Start pair selection; 'de->en' stays the
    // default for compatibility with existing constructions/tests.
    this.state = {
      pair: deps.initialPair ?? 'de->en',
      phase: 'idle',
      // Issue #24 (AC-2): boot-restore captions, already capped to the
      // bounded render window by capCaptionWindow.
      captions: capCaptionWindow(deps.initialCaptions ?? []),
      generation: 0,
    };
  }

  getState(): SessionState {
    return this.state;
  }

  /**
   * Issue #24 observability: live sizes of the per-segment bookkeeping
   * (bounded by PIPELINE_BOOKKEEPING_CAP) — used by headless QA checks.
   */
  bookkeepingSizes(): { provisional: number; finalizedSegments: number } {
    return {
      provisional: this.provisional.size,
      finalizedSegments: this.finalizedSegments.size,
    };
  }

  /**
   * Issue #42 observability: the current context sentences (oldest-first),
   * bounded by CONTEXT_WINDOW_MAX — used by tests and headless QA checks.
   */
  contextSentences(): string[] {
    return [...this.contextBuffer];
  }

  /** Append one finalized source sentence, evicting past CONTEXT_WINDOW_MAX. */
  private pushContextSentence(sentence: string): void {
    this.contextBuffer.push(sentence);
    while (this.contextBuffer.length > CONTEXT_WINDOW_MAX) this.contextBuffer.shift();
  }

  private dispatch(action: SessionAction): void {
    this.state = reduceSession(this.state, action);
    this.deps.onState(this.state);
  }

  private isStale(generation: number, pair: LangPair): boolean {
    return this.stopped || this.state.generation !== generation || this.state.pair !== pair;
  }

  /**
   * Callbacks capture the pair/generation of THEIR engine instance (AC-8) —
   * AND the engine identity itself (AC-RO-12e): once the engine is swapped
   * out / disposed, its late worker messages are dropped here so they can
   * never emit into the new state (unwire-before-dispose semantics).
   */
  private wireCallbacks(
    engineBox: { engine: AsrEngine | null },
    pair: LangPair,
    generation: number,
    dropLateMessages: boolean,
  ): AsrCallbacks {
    return {
      // Issue #69 Part 3 (AC-ST-2): the optional stable/unstable split is
      // forwarded additively — engines that do not provide it (undefined)
      // keep today's full-text rendering everywhere downstream.
      onPartial: (id, text, ts, stableText) => {
        if (dropLateMessages && this.engine !== engineBox.engine) return; // AC-RO-12e
        this.markEngineOutput();
        this.handlePartial(id, text, ts, pair, generation, stableText);
      },
      onFinal: (id, text, startMs, endMs) => {
        if (dropLateMessages && this.engine !== engineBox.engine) return; // AC-RO-12e
        this.markEngineOutput(true);
        void this.handleFinal(id, text, startMs, endMs, pair, generation);
      },
    };
  }

  /**
   * AC-RO-12e-safe engine creation: the factory receives callbacks that are
   * bound to the CREATED engine (resolved after the factory returns), so a
   * message arriving after the engine was swapped out is dropped, never
   * emitted into the new state.
   */
  private createEngine(pair: LangPair, generation: number): AsrEngine {
    const engineBox: { engine: AsrEngine | null } = { engine: null };
    // AC-RO-15: with the flag OFF the late-message guard is INERT — every
    // code path stays byte-identical to the pre-fix build.
    const dropLateMessages = this.rolloverEnabled();
    const engine = this.deps.getAsrEngine(
      pair,
      generation,
      this.wireCallbacks(engineBox, pair, generation, dropLateMessages),
    );
    engineBox.engine = engine;
    return engine;
  }

  /** AC-RO-12a/13: any engine output proves the swapped-in engine alive. */
  private markEngineOutput(isFinal = false): void {
    const now = (this.deps.now ?? Date.now)();
    this.healthProductive = true;
    if (isFinal) this.watchdogLastFinalAt = now;
    if (
      isFinal &&
      this.rolloverSwappedAt !== 0 &&
      !this.rolloverFirstFinalLogged &&
      this.engine !== null &&
      this.engine === this.healthEngine
    ) {
      this.rolloverFirstFinalLogged = true;
      diagLog(`pipeline: rollover first-final latencyMs=${Math.round(now - this.rolloverSwappedAt)}`);
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    const { pair, generation } = this.state;
    this.engine = this.createEngine(pair, generation);
    this.dispatch({ type: 'START' });
    this.armRolloverTimer();
    this.armWatchdog();
  }

  /** Feed one PCM chunk from the capture layer (AC-3). */
  handleAudioChunk(chunk: PcmChunk): void {
    // DEBUG-FILTER instrument: chunk receipt counter — drops between the worklet and here become visible
    this.dbgChunkCount = (this.dbgChunkCount ?? 0) + 1;
    if (this.dbgChunkCount % 100 === 1) diagLog(`audio: chunk #${this.dbgChunkCount} t=${Date.now() % 100000}`);
    // AC-RO-11b/12c: retain every chunk of the CURRENT engine's un-finalized
    // window (flag ON only — with the flag OFF nothing is tracked and every
    // code path stays byte-identical, AC-RO-15). Recovery re-feeds the whole
    // window into the replacement engine, so no chunk is ever lost to a swap.
    if (this.rolloverEnabled() && !this.stopped) this.trackRolloverWindow(chunk);
    if (this.stopped || !this.engine) return;
    // AudioContext.currentTime shares its origin with performance.now(), so
    // chunk timestamps are comparable with recorder "now" (AC-11 hooks).
    this.deps.latency.markAudioSpoken('live', chunk.timestampMs);
    this.engine.feed(chunk.samples, chunk.timestampMs);
  }

  /** AC-RO-11b: remember one chunk in the un-finalized window. */
  private trackRolloverWindow(chunk: PcmChunk): void {
    this.rolloverWindow.push(chunk);
    // AC-RO-11c: bounded buffer (default 120 s of chunk timestamps); the
    // oldest overflow is dropped FAIL-LOUD, never fail-silent.
    while (
      this.rolloverWindow.length > 1 &&
      chunk.timestampMs - this.rolloverWindow[0].timestampMs > ROLLOVER_REFEED_WINDOW_MS
    ) {
      this.rolloverWindow.shift();
      this.rolloverWindowDropped += 1;
      if (this.rolloverWindowDropped === 1 || this.rolloverWindowDropped % 100 === 0) {
        diagLog(`pipeline: rollover window-cap drop droppedChunks=${this.rolloverWindowDropped}`);
      }
    }
  }

  private handlePartial(
    segmentId: string,
    text: string,
    _timestampMs: number,
    pair: LangPair,
    generation: number,
    stableText?: string,
  ): void {
    if (this.isStale(generation, pair)) return;
    this.deps.latency.markPartialRendered(segmentId);
    if (this.stableTailEnabled() && stableText !== undefined) {
      // Issue #69 Part 3 (AC-ST-3): the PARTIAL caption renders the STABLE
      // (open) text only — the unstable tail is withheld until it stabilizes
      // into a later partial or the FINAL (which always renders in full,
      // AC-ST-4, via the existing id-keyed upsert).
      if (stableText) {
        this.dispatch({ type: 'PARTIAL', segmentId, text: stableText, pair, generation });
      } else {
        // Empty stable part: the segment's PREVIOUSLY SHOWN text is retained
        // (a caption never flashes empty mid-utterance). Nothing shown yet
        // for a fresh segment => withhold entirely: no caption row, and no
        // provisional MT pass whose result would drop against a missing
        // caption (AC-ST-5 scope note in the #69 handoff).
        const prev = this.state.captions.find((c) => c.id === segmentId);
        if (!prev) return;
        this.dispatch({ type: 'PARTIAL', segmentId, text: prev.sourceText, pair, generation });
      }
    } else {
      this.dispatch({ type: 'PARTIAL', segmentId, text, pair, generation });
    }
    // Provisional (streaming MT) translations are UNAFFECTED by the mask
    // (AC-ST-5 recorded decision): they keep translating the FULL partial
    // text exactly as today.
    this.maybeScheduleProvisional(segmentId, text, pair, generation, false);
  }

  /**
   * Throttled streaming translation of the still-partial text (issue #8):
   * at most one in-flight provisional MT per segment, min interval
   * PROVISIONAL_THROTTLE_MS, only on material text change; a newer partial
   * during the in-flight pass marks the segment dirty and re-runs once after
   * completion. Provisional work respects generation+pair (AC-8) and never
   * runs after stop/pause; the segment FINAL supersedes it (AC-PT-2/4).
   */
  private maybeScheduleProvisional(
    segmentId: string,
    text: string,
    pair: LangPair,
    generation: number,
    force: boolean,
  ): void {
    if (this.isStale(generation, pair) || this.state.phase !== 'recording') return;
    if (this.finalizedSegments.has(segmentId)) return; // FINAL supersedes provisional
    const throttleMs = this.deps.provisionalThrottleMs ?? PROVISIONAL_THROTTLE_MS;
    const now = this.deps.now ?? Date.now;
    let st = this.provisional.get(segmentId);
    if (!st) {
      st = { lastDispatchedAt: 0, lastScheduledText: null, inFlight: false, dirty: false, pendingText: null };
      this.provisional.set(segmentId, st);
      // Issue #24: bounded bookkeeping — never evict an in-flight segment's
      // state (its dirty re-run lives there).
      if (this.provisional.size > PIPELINE_BOOKKEEPING_CAP) {
        for (const [oldId, oldSt] of this.provisional) {
          if (this.provisional.size <= PIPELINE_BOOKKEEPING_CAP) break;
          if (oldSt.inFlight) continue;
          this.provisional.delete(oldId);
        }
      }
    }
    if (st.inFlight) {
      st.dirty = true;
      st.pendingText = text;
      return;
    }
    if (!isMaterialPartialChange(st.lastScheduledText, text)) return;
    if (!force && now() - st.lastDispatchedAt < throttleMs) return;
    st.lastDispatchedAt = now();
    st.lastScheduledText = text;
    st.inFlight = true;
    void this.runProvisional(segmentId, text, pair, generation);
  }

  private async runProvisional(
    segmentId: string,
    text: string,
    pair: LangPair,
    generation: number,
  ): Promise<void> {
    try {
      const mt = await this.deps.getMtEngine(pair);
      const { from, to } = parsePair(pair);
      const result = await translateWithTimings(mt, text, from, to);
      if (this.isStale(generation, pair) || this.finalizedSegments.has(segmentId)) return;
      this.dispatch({
        type: 'TRANSLATED',
        segmentId,
        translatedText: result.text,
        generation,
        provisional: true,
      });
    } catch {
      // Provisional failures stay silent-ish (no banner spam, AC issue #8):
      // the final translation path owns error reporting; a failed provisional
      // simply shows no provisional text.
    } finally {
      const st = this.provisional.get(segmentId);
      if (st) {
        st.inFlight = false;
        const pending = st.pendingText;
        st.pendingText = null;
        st.dirty = false;
        if (pending !== null) {
          // Dirty re-run (bypasses the throttle — the MT pass already took
          // its slot of the budget); the material gate still applies.
          this.maybeScheduleProvisional(segmentId, pending ?? '', pair, generation, true);
        }
      }
    }
  }

  private async handleFinal(
    segmentId: string,
    text: string,
    startMs: number | null,
    endMs: number | null,
    pair: LangPair,
    generation: number,
  ): Promise<void> {
    if (this.isStale(generation, pair)) return;
    // AC-RO-11b: a dispatched FINAL covers every chunk fed since the previous
    // FINAL — the un-finalized window restarts empty from here.
    this.rolloverWindow = [];
    // From here on, the FINAL owns this segment: any in-flight or later
    // provisional result is dead and must not overwrite the final (AC-PT-2).
    this.finalizedSegments.add(segmentId);
    // Issue #24: bounded bookkeeping (oldest segment ids evicted; ids are
    // never revisited that far back in a live session).
    pruneSetOldest(this.finalizedSegments, PIPELINE_BOOKKEEPING_CAP);
    this.dispatch({ type: 'FINAL', segmentId, text, pair, generation });
    // TEMP instrumented: FINAL timeline on the console bridge — words/chars per
    // finalized segment, to quantify capture loss against known clip refs.
    try {
      const w = text.trim().split(/\s+/).filter(Boolean).length;
      console.log(`[diag] ${new Date().toISOString().slice(11, 23)} asr: FINAL words=${w} chars=${text.length} text=${text.slice(0, 70)}`);
    } catch { /* instrument only */ }

    // Issue #42 (edge case): an empty/whitespace-only FINAL neither enters the
    // context buffer nor triggers MT — it would only burn an MT pass on ''.
    // The transcript keeps the finalized (empty) source text as today.
    const sourceSentence = toSentenceLine(text);
    if (!sourceSentence) {
      this.provisional.delete(segmentId);
      return;
    }

    // Issue #53 (AC-FRAG-1/2): a sub-threshold finalized segment is BUFFERED,
    // never translated solo: it does NOT call MT, does NOT enter the context
    // buffer, does NOT fire onTranslated (⇒ nothing persisted or spoken —
    // AC-FRAG-7), and its caption stays the dispatched source-only FINAL
    // (translatedText: null — AC-FRAG-8 default, OQ-1 KEEP CAPTION). Its own
    // partial bookkeeping dies here (the FINAL supersedes provisional work,
    // AC-PT-2 — the partials themselves were throttled as usual).
    if (this.fragmentPolicyEnabled()) {
      const durationMs = segmentDurationMs(startMs, endMs);
      if (isFragmentSegment(sourceSentence, durationMs)) {
        this.provisional.delete(segmentId);
        this.bufferFragment(segmentId, sourceSentence, pair, generation);
        return;
      }
    }

    // Issue #53 (AC-FRAG-3/4): the merged unit = buffered fragment chain + THIS
    // final (buffer + " " + next, whitespace-collapsed), translated as ONE unit
    // (exactly one translateWithTimings call — no extra MT pass for the
    // fragments). The merged translation dispatches under THIS segment's id;
    // onTranslated fires exactly once with the merged source text; the merged
    // sentence enters the context buffer exactly once (the fragments never
    // enter separately).
    const fragmentChain = this.takeFragmentBuffer(pair, generation);
    const chainText = fragmentChain
      ? toSentenceLine(fragmentChain.map((f) => f.text).join(' '))
      : null;
    const mergedText = chainText ? toSentenceLine(`${chainText} ${text}`) : null;
    if (mergedText && fragmentChain) {
      // Issue #71 (AC-CM-2, additive render-state marker): stamp the chain
      // collapse BEFORE the merged translation lands — the anchor row shows
      // the joined source while MT is in flight; members hide immediately.
      this.dispatchMergeMarkers(segmentId, fragmentChain, mergedText, pair, generation);
    }
    await this.translateFinalUnit(
      segmentId,
      mergedText ?? text,
      mergedText ?? sourceSentence,
      mergedText ?? text,
      pair,
      generation,
    );
  }

  /**
   * Issue #71 (AC-CM): stamp the RENDER-STATE-ONLY merge markers for a
   * resolved fragment chain — the anchor row carries `mergedSource` (the
   * exact joined text that was translated), every non-anchor member
   * `mergedInto: anchorId`. Dispatches through the reducer, which skips
   * evicted/unknown ids (no phantom rows). NO storage effect: transcripts
   * keep receiving exactly today's per-segment rows (AC-CM-9).
   */
  private dispatchMergeMarkers(
    anchorId: string,
    chain: Array<{ id: string; text: string }>,
    mergedSource: string,
    pair: LangPair,
    generation: number,
  ): void {
    this.dispatch({
      type: 'MERGE_CAPTIONS',
      anchorId,
      memberIds: chain.filter((f) => f.id !== anchorId).map((f) => f.id),
      mergedSource,
      pair,
      generation,
    });
  }

  /** Kill-switch + explicit dep override (AC-FRAG-11). */
  private fragmentPolicyEnabled(): boolean {
    return this.deps.fragmentPolicy ?? isFragmentMergeEnabled();
  }

  /** Issue #69 Part 3 (AC-ST-1): kill-switch + explicit dep override. */
  private stableTailEnabled(): boolean {
    return this.deps.stableTail ?? isStableTailEnabled();
  }

  /** Issue #69 Part 2 (AC-RO-1): kill-switch + explicit dep override. */
  private rolloverEnabled(): boolean {
    return this.deps.rollover ?? isAsrRolloverEnabled();
  }

  /**
   * Issue #69 observability (tests + device QA, AC-RO-6): whether a rollover
   * is currently swapping engines.
   */
  isRolloverInFlight(): boolean {
    return this.rolloverInFlight;
  }

  /**
   * Issue #69 Part 2 (AC-RO-2): arm the SINGLE rollover timer — armed when
   * the flag is ON and the session is recording (start/resume/switchPair);
   * the arm-time pair/generation guard in the callback makes any fire after
   * a pair switch a NO-OP (AC-RO-7, the fragment-flush-timer pattern).
   * With the flag OFF no timer exists at all (byte-identical, AC-RO-1).
   */
  private armRolloverTimer(): void {
    this.clearRolloverTimer();
    if (!this.rolloverEnabled()) return;
    const { pair, generation } = this.state;
    const intervalMs = this.deps.rolloverIntervalMs ?? ROLLOVER_INTERVAL_MS;
    this.rolloverTimer = setInterval(() => {
      if (this.isStale(generation, pair) || this.state.phase !== 'recording') return;
      void this.requestRollover('timer');
    }, intervalMs);
  }

  private clearRolloverTimer(): void {
    if (this.rolloverTimer !== null) {
      clearInterval(this.rolloverTimer);
      this.rolloverTimer = null;
    }
  }

  /**
   * Issue #69 Part 2 (AC-RO-3/4/10): the silent rollover — the SINGLE entry
   * point behind both the ~10-min timer and any future adaptive trigger
   * (AC-RO-10 seam: a follow-up can call `requestRollover('adaptive')` with
   * NO contract change).
   *
   * Swaps the ASR engine for the SAME pair WITHOUT switch-pair semantics:
   * NO `SWITCH_PAIR` dispatch, NO generation bump (a bump would (a)
   * stale-drop in-flight MT results and (b) make `takeFragmentBuffer`
   * discard a buffered fragment chain — AC-RO-3), captions / MT context /
   * fragment buffer / per-segment bookkeeping are all retained.
   *
   * Sequence (AC-RO-4): (1) bounded finish-flush of the old engine's open
   * partial through the EXISTING worker `finish` protocol — the flushed
   * FINAL flows through the old engine's still-wired callbacks and
   * finalizes/translates/persists/speaks EXACTLY ONCE (AC-RO-5); on timeout
   * the open partial is ABANDONED (never re-finalized by the new engine);
   * (2) `dispose()` the old engine (worker terminated exactly once — the
   * #68/#49 no-accumulation rule, AC-RO-6); (3) create the new engine for
   * the SAME pair + generation via the existing `getAsrEngine` dep; audio
   * arriving before the new engine is ready is buffered by its existing
   * `pending` queue.
   *
   * Returns true iff a rollover actually swapped the engine.
   */
  async requestRollover(reason: string): Promise<boolean> {
    if (this.rolloverInFlight) return false; // no stacking (AC-RO-2)
    if (this.stopped || this.state.phase !== 'recording') return false; // AC-RO-7
    if (!this.rolloverEnabled()) return false;
    const oldEngine = this.engine;
    if (!oldEngine) return false;
    const { pair, generation } = this.state;
    const now = this.deps.now ?? Date.now;
    this.rolloverInFlight = true;
    try {
      console.debug(`pipeline: silent asr rollover (${reason})`);
      // AC-RO-13: machine-greppable START line (reason, pair, old engine).
      diagLog(
        `pipeline: rollover start reason=${reason} pair=${pair} generation=${generation} oldEngine=${this.engineTag(oldEngine)}`,
      );
      const flushTimeoutMs = this.deps.rolloverFlushTimeoutMs ?? ROLLOVER_FLUSH_TIMEOUT_MS;
      const flushStartedAt = now();
      let flushTimedOut = false;
      try {
        await withTimeout(
          oldEngine.flush?.() ?? Promise.resolve(),
          flushTimeoutMs,
          `rollover flush did not complete within ${Math.round(flushTimeoutMs / 1000)}s`,
        );
      } catch (err) {
        // AC-RO-11b: a flush timeout/failure is NO LONGER a silent abandonment
        // — the un-finalized window stays buffered in `rolloverWindow` and is
        // re-fed into the replacement engine below (exactly ONE FINAL covers
        // it through the normal path).
        flushTimedOut = true;
        diagLog(
          `pipeline: rollover flush outcome=timed-out elapsedMs=${Math.round(now() - flushStartedAt)} error="${err instanceof Error ? err.message : String(err)}"`,
        );
      }
      if (!flushTimedOut) {
        diagLog(`pipeline: rollover flush outcome=completed elapsedMs=${Math.round(now() - flushStartedAt)}`);
      }
      // AC-RO-7: a pair switch / stop / dispose landed during the flush wait
      // — it owns the engine lifecycle; this rollover is a NO-OP (never a
      // half-swapped engine, never an engine created for a stale phase).
      if (this.engine !== oldEngine) return false;
      if (this.stopped || this.state.phase !== 'recording') return false;
      if (this.state.pair !== pair || this.state.generation !== generation) return false;
      // (2) dispose the old engine (exactly once, AC-RO-6); a dispose/
      // terminate race must never escape as an unhandled rejection
      // (AC-RO-12e) and its late callbacks are dead (identity guard).
      this.disposeEngineQuietly(oldEngine);
      // #75 rework 1: chunks tracked FROM HERE ON were never delivered to the
      // old engine (it is disposed — its feed drops them). A takeover engine
      // (persistent shared worker) only needs this undelivered TAIL: the
      // chunks BEFORE the mark are already in the continuing worker session
      // and are covered by the handoff reset-final — re-feeding them would
      // duplicate recognition. A terminate-mode engine re-feeds everything.
      const undeliveredFrom = this.rolloverWindow.length;
      this.rolloverSwappedAt = now();
      this.rolloverFirstFinalLogged = false;
      this.engine = this.createEngine(pair, generation);
      // Arm BEFORE the re-feed: a replacement that synchronously produces
      // output for the re-fed window is immediately productive (AC-RO-12a).
      this.armEngineHealthCheck(this.engine, pair, generation, 1);
      const refeed = this.refeedFor(this.engine, undeliveredFrom);
      diagLog(
        `pipeline: rollover end status=swapped reason=${reason} durationMs=${Math.round(now() - flushStartedAt)} refeedChunks=${refeed} undeliveredFrom=${undeliveredFrom} takeover=${(this.engine as { takesOverUpstreamAudio?: boolean }).takesOverUpstreamAudio === true} windowDropped=${this.rolloverWindowDropped}`,
      );
      return true;
    } finally {
      this.rolloverInFlight = false;
    }
  }

  /** AC-RO-13 helper: greppable engine identity (type + language). */
  private engineTag(engine: AsrEngine): string {
    const type = (engine as { constructor?: { name?: string } }).constructor?.name ?? 'unknown';
    return `${type}:${engine.language}`;
  }

  /** AC-RO-12e: a throwing dispose/terminate must never escape the swap. */
  private disposeEngineQuietly(engine: AsrEngine): void {
    try {
      engine.dispose();
    } catch (err) {
      diagLog(
        `pipeline: rollover dispose-error engine=${this.engineTag(engine)} error="${err instanceof Error ? err.message : String(err)}"`,
      );
    }
  }

  /**
   * #75 rework 1: takeover engines (persistent shared worker — the session's
   * already-consumed audio is covered by the handoff reset-final) only get
   * the UNDELIVERED tail re-fed; terminate-mode engines get the whole window
   * (unchanged pre-rework behavior).
   */
  private refeedFor(engine: AsrEngine, undeliveredFrom: number): number {
    const takeover = (engine as { takesOverUpstreamAudio?: boolean }).takesOverUpstreamAudio === true;
    return takeover
      ? this.refeedRolloverWindowFrom(engine, undeliveredFrom)
      : this.refeedRolloverWindow(engine);
  }

  private refeedRolloverWindowFrom(engine: AsrEngine, fromIndex: number): number {
    const tail = this.rolloverWindow.slice(fromIndex);
    for (const chunk of tail) engine.feed(chunk.samples, chunk.timestampMs);
    return tail.length;
  }

  /**
   * AC-RO-11b/12c: feed the retained un-finalized window into `engine` (in
   * arrival order, BEFORE any live chunk reaches it). The window is NOT
   * cleared here: it clears only when a covering FINAL is dispatched
   * (handleFinal) — a replacement engine that ALSO hangs re-feeds the same
   * audio forward, so no chunk is ever lost, and since every dead engine is
   * disposed before the next re-feed, exactly ONE FINAL ever covers it.
   */
  private refeedRolloverWindow(engine: AsrEngine): number {
    const window = this.rolloverWindow;
    for (const chunk of window) engine.feed(chunk.samples, chunk.timestampMs);
    return window.length;
  }

  /**
   * AC-RO-12a: arm the SINGLE first-output health check for `engine` — it
   * must emit its first FINAL (or first PARTIAL; both prove the engine is
   * producing recognition output) within the health window, measured from
   * the swap (creation), not from rollover start. Never accumulated.
   */
  private armEngineHealthCheck(engine: AsrEngine, pair: LangPair, generation: number, attempt: number): void {
    this.clearHealthCheck();
    this.healthEngine = engine;
    this.healthAttempt = attempt;
    this.healthProductive = false;
    const windowMs = this.deps.rolloverHealthWindowMs ?? ROLLOVER_HEALTH_WINDOW_MS;
    this.healthTimer = setTimeout(() => {
      this.healthTimer = null;
      this.onEngineHealthDeadline(engine, pair, generation);
    }, windowMs);
  }

  private clearHealthCheck(): void {
    if (this.healthTimer !== null) {
      clearTimeout(this.healthTimer);
      this.healthTimer = null;
    }
  }

  /**
   * AC-RO-12b: the health window elapsed without ANY engine output. Recover
   * in order: (1) dispose the hung engine (worker terminated exactly once —
   * the AC-RO-6 rule extends to recovery), (2) retry new-engine creation up
   * to `rolloverRecoveryRetries` times, (3) fall back to a fresh instance of
   * the OLD (known-good) engine type; never leave the pipeline unwired while
   * phase === 'recording'. Stop / pair-switch / generation-bump abort
   * cleanly with the AC-RO-7 guards (AC-RO-12d).
   */
  private onEngineHealthDeadline(engine: AsrEngine, pair: LangPair, generation: number): void {
    if (this.stopped || this.engine !== engine) return; // lifecycle moved on
    if (this.healthProductive) return; // engine proved itself within the window
    if (this.state.phase !== 'recording' || this.state.pair !== pair || this.state.generation !== generation) {
      return; // AC-RO-12d: no recovery for a stale pair/generation/phase
    }
    const retries = this.deps.rolloverRecoveryRetries ?? ROLLOVER_RECOVERY_RETRIES;
    // healthAttempt = engines created for this episode (1 = the swap engine).
    // Allowed: 1 swap + `retries` plain retries + 1 old-type fallback; once
    // the fallback ALSO misses its window, stop (Q3: keep recording, fail
    // loud) — never an infinite recovery loop.
    if (this.healthAttempt >= retries + 2) {
      diagLog(
        `pipeline: rollover fail status=recovery-exhausted attempts=${this.healthAttempt} pair=${pair} generation=${generation}`,
      );
      return;
    }
    const kind = this.healthAttempt <= retries ? 'retry' : 'fallback-old-type';
    const attempt = this.healthAttempt;
    const backoffMs = this.deps.rolloverRecoveryBackoffMs ?? ROLLOVER_RECOVERY_BACKOFF_MS;
    diagLog(
      `pipeline: rollover recovery attempt=${attempt}/${retries} outcome=dispose-hung kind=${kind} backoffMs=${backoffMs} engine=${this.engineTag(engine)}`,
    );
    // #75 rework 1: chunks tracked FROM HERE ON were never delivered to the
    // hung engine (it is disposed below) — only this undelivered tail is
    // re-fed to the replacement (takeover-aware; see refeedFor).
    const undeliveredFrom = this.rolloverWindow.length;
    this.disposeEngineQuietly(engine); // exactly once per hung engine
    // #75 rework 1: BACKOFF before the replacement — an immediate re-init
    // under memory pressure fails repeatedly (measured: every init hung
    // back-to-back). The same lifecycle guards re-run when it elapses.
    this.healthTimer = setTimeout(() => {
      this.healthTimer = null;
      if (this.stopped || this.engine !== engine) return; // lifecycle moved on
      if (this.state.phase !== 'recording' || this.state.pair !== pair || this.state.generation !== generation) {
        return; // AC-RO-12d: no recovery for a stale pair/generation/phase
      }
      const replacement = this.createEngine(pair, generation);
      this.engine = replacement;
      // Arm BEFORE the re-feed (same reason as in requestRollover).
      this.armEngineHealthCheck(replacement, pair, generation, attempt + 1);
      const refeed = this.refeedFor(replacement, undeliveredFrom);
      diagLog(
        `pipeline: rollover recovery attempt=${attempt}/${retries} outcome=created-replacement kind=${kind} refeedChunks=${refeed} undeliveredFrom=${undeliveredFrom} engine=${this.engineTag(replacement)}`,
      );
    }, backoffMs);
  }

  /** AC-RO-14 observability: FINAL-production watchdog counter (QA/rig). */
  noFinalWatchdogCount(): number {
    return this.watchdogNoFinalCount;
  }

  /**
   * AC-RO-14: arm the FINAL-production watchdog — armed for ALL engines but
   * ONLY when the rollover flag is ON (flag OFF: no timer exists at all,
   * byte-identical, AC-RO-15). Counts consecutive audio seconds without a
   * FINAL; past `finalWatchdogSilenceMs` it emits a diag line per second and
   * increments the exposed counter (fail-loud, never fail-silent).
   */
  private armWatchdog(): void {
    this.clearWatchdog();
    if (!this.rolloverEnabled()) return; // AC-RO-15: flag OFF => no timer
    const silenceMs = this.deps.finalWatchdogSilenceMs ?? FINAL_WATCHDOG_SILENCE_MS;
    this.watchdogLastFinalAt = (this.deps.now ?? Date.now)();
    this.watchdogTimer = setInterval(() => {
      if (this.stopped || this.state.phase !== 'recording') return;
      const silentMs = (this.deps.now ?? Date.now)() - this.watchdogLastFinalAt;
      if (silentMs >= silenceMs) {
        this.watchdogNoFinalCount += 1;
        diagLog(`asr: watchdog no-final for ${Math.round(silentMs / 1000)}s count=${this.watchdogNoFinalCount}`);
      }
    }, 1_000);
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /** Issue #53 observability: live fragment-buffer size (tests + QA checks). */
  fragmentBufferSize(): number {
    return this.fragmentBuffer.length;
  }

  /**
   * AC-FRAG-2/4: buffer one fragment, then re-arm the SINGLE silence timer
   * (reset-on-event — no timer accumulation). Exceeding either buffer bound
   * flushes the accumulated chain best-effort as ONE unit; buffering
   * restarts empty.
   */
  private bufferFragment(segmentId: string, sentence: string, pair: LangPair, generation: number): void {
    this.fragmentBuffer.push({ id: segmentId, text: sentence });
    this.armFragmentFlushTimer(pair, generation);
    const chars = this.fragmentBuffer.reduce((s, f) => s + f.text.length, 0);
    if (this.fragmentBuffer.length > FRAGMENT_BUFFER_MAX_COUNT || chars > FRAGMENT_BUFFER_MAX_CHARS) {
      void this.flushFragmentBuffer('buffer-cap', pair, generation);
    }
  }

  /**
   * Take (and clear) the buffer for a merge/flush; stale generations/pairs
   * discard instead (AC-FRAG-6/AC-8 by construction — resetEphemeralState
   * already cleared them; the check is the belt).
   */
  private takeFragmentBuffer(pair: LangPair, generation: number): Array<{ id: string; text: string }> | null {
    if (this.fragmentBuffer.length === 0) return null;
    this.clearFragmentFlushTimer();
    if (this.isStale(generation, pair)) {
      this.fragmentBuffer = [];
      return null;
    }
    const buffered = this.fragmentBuffer;
    this.fragmentBuffer = [];
    return buffered;
  }

  /**
   * AC-FRAG-4/5/6 flush: the accumulated chain translates AS-IS best-effort
   * through the NORMAL translation path (OQ-3 translate-as-is: a real short
   * utterance still gets translated). The merged unit is booked under the
   * FIRST fragment's id (a caption that already exists — upsert fills its
   * translatedText; the other fragment captions stay source-only per
   * AC-FRAG-8), and onTranslated fires exactly once with the merged source.
   * Resolves when the guarded unit settled (the STOP path awaits it so the
   * result lands while the pipeline is still live; timer/cap callers
   * fire-and-forget).
   */
  private flushFragmentBuffer(reason: string, pair: LangPair, generation: number): Promise<void> {
    const buffered = this.takeFragmentBuffer(pair, generation);
    if (!buffered) return Promise.resolve();
    if (this.isStale(generation, pair) || this.stopped) return Promise.resolve();
    const merged = toSentenceLine(buffered.map((f) => f.text).join(' '));
    if (!merged) return Promise.resolve();
    console.debug(`pipeline: fragment buffer flushed (${reason})`);
    // Issue #71 (AC-CM-1, additive render-state marker): collapse the chain's
    // caption rows BEFORE the merged translation lands — the anchor (the
    // FIRST fragment's caption, already in render state) shows the joined
    // source; the member rows hide. Render-state only, no storage change.
    this.dispatchMergeMarkers(buffered[0].id, buffered, merged, pair, generation);
    return this.translateFinalUnit(buffered[0].id, merged, merged, merged, pair, generation).catch(
      () => undefined, // best-effort — the guarded path already reports errors
    );
  }

  private armFragmentFlushTimer(pair: LangPair, generation: number): void {
    this.clearFragmentFlushTimer();
    this.fragmentFlushTimer = setTimeout(() => {
      this.fragmentFlushTimer = null;
      if (this.isStale(generation, pair) || this.state.phase !== 'recording') return;
      void this.flushFragmentBuffer('silence', pair, generation);
    }, this.deps.fragmentFlushSilenceMs ?? FRAGMENT_FLUSH_SILENCE_MS);
  }

  private clearFragmentFlushTimer(): void {
    if (this.fragmentFlushTimer !== null) {
      clearTimeout(this.fragmentFlushTimer);
      this.fragmentFlushTimer = null;
    }
  }

  /**
   * The shared FINAL translation unit (issue #53 refactor of handleFinal's
   * tail — behavior-identical for a plain FINAL; the fragment flush and the
   * merged path route through the same guards: context snapshot + single
   * push, ONE translateWithTimings call under ONE timeout guard, AC-CX-2
   * strip, stale-drop, error taxonomy, exactly-once onTranslated).
   */
  private async translateFinalUnit(
    segmentId: string,
    /** Raw finalized source text — travels on onTranslated for persistence. */
    sourceRaw: string,
    /** The sentence that enters the context buffer (merged units enter once). */
    contextSentence: string,
    /** The sentence to translate (for merged units, the merged raw text). */
    mtSentence: string,
    pair: LangPair,
    generation: number,
  ): Promise<void> {
    // Issue #42 (AC-CX-1/3/11): snapshot the bounded context BEFORE this
    // segment enters it, then record this unit's source sentence at FINAL
    // dispatch time — an MT failure below never corrupts or removes it, and
    // the next FINAL still sees it.
    const context = selectContextWithinBudget(this.contextBuffer);
    this.pushContextSentence(contextSentence);
    const mtInput = buildContextAwareMtInput(context, mtSentence);

    // Translation runs async; a switch mid-translation drops the result (AC-8).
    // The timeout guard turns a hung MT engine/promise into a visible error
    // instead of silently missing translations. Context-awareness stays ONE
    // translateWithTimings call per FINAL (2 passes for pivot, 1 direct) under
    // this single guard (AC-CX-4/8) — no second timer, no extra passes.
    const timeoutMs = this.deps.mtTimeoutMs ?? MT_TIMEOUT_MS;
    try {
      await withTimeout(
        (async () => {
          const mt = await this.deps.getMtEngine(pair);
          const { from, to } = parsePair(pair);
          const result = await translateWithTimings(mt, mtInput, from, to);
          // AC-CX-2: the model translated context + sentence as one block;
          // only segment N's translation is dispatched/stored/spoken.
          const translatedText = stripContextTranslation(result.text, context.length);
          if (this.isStale(generation, pair)) return;
          this.deps.latency.markSegmentFinalized(segmentId, result.passes);
          this.dispatch({ type: 'TRANSLATED', segmentId, translatedText, generation });
          this.deps.latency.markTranslationRendered(segmentId);
          // Issue #24: source text travels along so the app can persist the
          // full transcript history (persistence is never window-capped).
          // Issue #30: the speaker label is NOT forwarded to TTS.
          this.deps.onTranslated?.(segmentId, translatedText, pair, sourceRaw);
        })(),
        timeoutMs,
        `Translation did not complete within ${Math.round(timeoutMs / 1000)}s — check the model packs / engine state, then retry or switch pair.`,
      );
    } catch (err) {
      // MT failures (e.g. missing/failed model pack after a hot language
      // switch) must not become unhandled rejections; the transcript keeps the
      // finalized source text, and the failure becomes a visible banner.
      if (!this.isStale(generation, pair)) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('translation failed:', err);
        this.deps.onTranslationError?.(message);
      }
    } finally {
      this.provisional.delete(segmentId);
    }
  }

  async stop(): Promise<void> {
    // Issue #53 (AC-FRAG-6): ONE best-effort flush of a buffered fragment
    // chain through the normal guarded path BEFORE the stop flag flips —
    // a hung MT is bounded by the same timeout guard, and any result that
    // lands after the stop drops via the existing stale-guard (same as
    // today's in-flight finals).
    await this.flushFragmentBufferForStop();
    this.stopped = true;
    this.clearFragmentFlushTimer();
    this.clearRolloverTimer(); // AC-RO-2/7: no orphan rollover timer after stop
    this.clearHealthCheck(); // AC-RO-12d: stop aborts recovery cleanly
    this.clearWatchdog(); // AC-RO-14: no watchdog timer after stop
    this.resetEphemeralState();
    this.dispatch({ type: 'STOP' });
  }

  /** The stop-time flush: awaited while the pipeline is still live (see stop). */
  private async flushFragmentBufferForStop(): Promise<void> {
    try {
      await this.flushFragmentBuffer('stop', this.state.pair, this.state.generation);
    } catch {
      /* best-effort — never block or reject the stop */
    }
  }

  pause(): void {
    // Issue #53 (AC-FRAG-5/6): suspend the silence timer; the buffer is
    // RETAINED (AC-CX-10 parity — resume continues the same chain).
    this.clearFragmentFlushTimer();
    // Issue #69 (AC-RO-2): suspend the rollover timer too (AC-CX-10 parity).
    this.clearRolloverTimer();
    // AC-RO-12d/14: suspend the health check + watchdog with the session.
    this.clearHealthCheck();
    this.clearWatchdog();
    if (this.state.phase === 'recording') this.dispatch({ type: 'PAUSE' });
  }

  resume(): void {
    if (this.state.phase === 'paused') {
      this.dispatch({ type: 'RESUME' });
      // Restart the silence clock for a retained chain (single timer).
      if (this.fragmentBuffer.length > 0) {
        this.armFragmentFlushTimer(this.state.pair, this.state.generation);
      }
      // Re-arm the (single) rollover timer for the resumed session (AC-RO-2).
      this.armRolloverTimer();
      this.armWatchdog(); // AC-RO-14: watchdog resumes with the session
      // AC-RO-12a: an engine swapped in before the pause that never proved
      // productive re-arms its (single) health check on resume.
      if (this.healthEngine !== null && this.healthEngine === this.engine && !this.healthProductive) {
        this.armEngineHealthCheck(this.engine, this.state.pair, this.state.generation, this.healthAttempt);
      }
    }
  }

  /** Hot language switch (AC-8): bumps generation, swaps engine, clears captions. */
  async switchPair(pair: LangPair): Promise<void> {
    this.resetEphemeralState(); // in-flight provisional work is stale (AC-PT-4)
    this.clearRolloverTimer(); // AC-RO-7: a fire during the transition is a NO-OP anyway
    this.clearHealthCheck(); // AC-RO-12d: pair switch aborts recovery cleanly
    this.clearWatchdog(); // AC-RO-14: re-armed below for the new pair
    this.dispatch({ type: 'SWITCH_PAIR', pair });
    const generation = this.state.generation;
    this.engine = this.createEngine(pair, generation);
    await this.engine.reset();
    // Re-arm the rollover timer for the NEW pair/generation (AC-RO-7).
    this.armRolloverTimer();
    this.armWatchdog();
  }

  dispose(): void {
    this.resetEphemeralState();
    this.clearRolloverTimer(); // AC-RO-2/7: no orphan rollover timer after dispose
    this.clearHealthCheck(); // AC-RO-12d: dispose aborts recovery cleanly
    this.clearWatchdog(); // AC-RO-14: no watchdog timer after dispose
    this.engine?.dispose();
    this.engine = null;
  }

  /**
   * Drops all per-session ephemeral state (stop/pair-switch/dispose):
   * provisional bookkeeping (AC-PT-4) and the issue #42 context buffer
   * (AC-CX-7 stale context on a pair hot-switch, AC-CX-10 stop/dispose).
   * Pause/resume deliberately keeps both (AC-CX-10 retention), and the
   * buffer is never reseeded from persisted/boot-restored transcripts.
   */
  private resetEphemeralState(): void {
    this.provisional.clear();
    this.finalizedSegments.clear();
    this.contextBuffer.length = 0;
    // Issue #53 (AC-FRAG-6): stop/switch/dispose DISCARD the fragment buffer
    // (switch: captions are cleared anyway — no old-pair translation can land,
    // AC-8 by construction; dispose: dropped, no MT call) and the timer.
    this.fragmentBuffer = [];
    this.clearFragmentFlushTimer();
    // AC-RO-11b: the un-finalized window is (pair, generation)-scoped — a
    // stop / pair switch / dispose discards it (re-fed audio must never
    // cross pairs or outlive the session).
    this.rolloverWindow = [];
  }
}
