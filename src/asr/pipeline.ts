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
}

/** Generous MT timeout: a hung promise cannot be caught, only raced. */
export const MT_TIMEOUT_MS = 30_000;

/** Min interval between provisional translations of one segment (issue #8). */
export const PROVISIONAL_THROTTLE_MS = 700;

/** Min char-length growth for a partial change to count as "material". */
const PROVISIONAL_MIN_LENGTH_DELTA = 8;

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

  /** Callbacks capture the pair/generation of THEIR engine instance (AC-8). */
  private wireCallbacks(pair: LangPair, generation: number): AsrCallbacks {
    return {
      onPartial: (id, text, ts) => this.handlePartial(id, text, ts, pair, generation),
      onFinal: (id, text, startMs, endMs) =>
        void this.handleFinal(id, text, startMs, endMs, pair, generation),
    };
  }

  async start(): Promise<void> {
    this.stopped = false;
    const { pair, generation } = this.state;
    this.engine = this.deps.getAsrEngine(pair, generation, this.wireCallbacks(pair, generation));
    this.dispatch({ type: 'START' });
  }

  /** Feed one PCM chunk from the capture layer (AC-3). */
  handleAudioChunk(chunk: PcmChunk): void {
    if (this.stopped || !this.engine) return;
    // AudioContext.currentTime shares its origin with performance.now(), so
    // chunk timestamps are comparable with recorder "now" (AC-11 hooks).
    this.deps.latency.markAudioSpoken('live', chunk.timestampMs);
    this.engine.feed(chunk.samples, chunk.timestampMs);
  }

  private handlePartial(
    segmentId: string,
    text: string,
    _timestampMs: number,
    pair: LangPair,
    generation: number,
  ): void {
    if (this.isStale(generation, pair)) return;
    this.deps.latency.markPartialRendered(segmentId);
    this.dispatch({ type: 'PARTIAL', segmentId, text, pair, generation });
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
    _startMs: number,
    _endMs: number,
    pair: LangPair,
    generation: number,
  ): Promise<void> {
    if (this.isStale(generation, pair)) return;
    // From here on, the FINAL owns this segment: any in-flight or later
    // provisional result is dead and must not overwrite the final (AC-PT-2).
    this.finalizedSegments.add(segmentId);
    // Issue #24: bounded bookkeeping (oldest segment ids evicted; ids are
    // never revisited that far back in a live session).
    pruneSetOldest(this.finalizedSegments, PIPELINE_BOOKKEEPING_CAP);
    this.dispatch({ type: 'FINAL', segmentId, text, pair, generation });

    // Issue #42 (edge case): an empty/whitespace-only FINAL neither enters the
    // context buffer nor triggers MT — it would only burn an MT pass on ''.
    // The transcript keeps the finalized (empty) source text as today.
    const sourceSentence = toSentenceLine(text);
    if (!sourceSentence) {
      this.provisional.delete(segmentId);
      return;
    }

    // Issue #42 (AC-CX-1/3/11): snapshot the bounded context BEFORE this
    // segment enters it (context = previous finalized source sentences,
    // oldest-first, within the window cap + char budget), then record this
    // segment's source sentence at FINAL dispatch time — an MT failure below
    // never corrupts or removes it, and the next FINAL still sees it.
    const context = selectContextWithinBudget(this.contextBuffer);
    this.pushContextSentence(sourceSentence);
    const mtInput = buildContextAwareMtInput(context, text);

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
          this.deps.onTranslated?.(segmentId, translatedText, pair, text);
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
    this.stopped = true;
    this.resetEphemeralState();
    this.dispatch({ type: 'STOP' });
  }

  pause(): void {
    if (this.state.phase === 'recording') this.dispatch({ type: 'PAUSE' });
  }

  resume(): void {
    if (this.state.phase === 'paused') this.dispatch({ type: 'RESUME' });
  }

  /** Hot language switch (AC-8): bumps generation, swaps engine, clears captions. */
  async switchPair(pair: LangPair): Promise<void> {
    this.resetEphemeralState(); // in-flight provisional work is stale (AC-PT-4)
    this.dispatch({ type: 'SWITCH_PAIR', pair });
    const generation = this.state.generation;
    this.engine = this.deps.getAsrEngine(pair, generation, this.wireCallbacks(pair, generation));
    await this.engine.reset();
  }

  dispose(): void {
    this.resetEphemeralState();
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
  }
}
