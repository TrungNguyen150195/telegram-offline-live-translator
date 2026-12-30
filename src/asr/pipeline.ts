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
import { translateWithTimings, type MtEngine } from '../mt/translator';
import { reduceSession, type SessionState, type SessionAction } from '../session/sessionStore';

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
  onTranslated?: (segmentId: string, translatedText: string, pair: LangPair) => void;
  /**
   * Pair the pipeline starts in. MUST be the user's currently selected pair —
   * a pre-Start selection never goes through switchPair, so without this the
   * pipeline would silently default to 'de->en' (translations targeting the
   * wrong language). Defaults to 'de->en' for backwards compatibility.
   */
  initialPair?: LangPair;
}

/** Generous MT timeout: a hung promise cannot be caught, only raced. */
export const MT_TIMEOUT_MS = 30_000;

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

  constructor(private readonly deps: PipelineDeps) {
    // Honor the caller's (user's) pre-Start pair selection; 'de->en' stays the
    // default for compatibility with existing constructions/tests.
    this.state = {
      pair: deps.initialPair ?? 'de->en',
      phase: 'idle',
      captions: [],
      generation: 0,
    };
  }

  getState(): SessionState {
    return this.state;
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
      onPartial: (id, text) => this.handlePartial(id, text, pair, generation),
      onFinal: (id, text) => void this.handleFinal(id, text, pair, generation),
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

  private handlePartial(segmentId: string, text: string, pair: LangPair, generation: number): void {
    if (this.isStale(generation, pair)) return;
    this.deps.latency.markPartialRendered(segmentId);
    this.dispatch({ type: 'PARTIAL', segmentId, text, pair, generation });
  }

  private async handleFinal(
    segmentId: string,
    text: string,
    pair: LangPair,
    generation: number,
  ): Promise<void> {
    if (this.isStale(generation, pair)) return;
    this.dispatch({ type: 'FINAL', segmentId, text, pair, generation });

    // Translation runs async; a switch mid-translation drops the result (AC-8).
    // The timeout guard turns a hung MT engine/promise into a visible error
    // instead of silently missing translations.
    const timeoutMs = this.deps.mtTimeoutMs ?? MT_TIMEOUT_MS;
    try {
      await withTimeout(
        (async () => {
          const mt = await this.deps.getMtEngine(pair);
          const { from, to } = parsePair(pair);
          const result = await translateWithTimings(mt, text, from, to);
          if (this.isStale(generation, pair)) return;
          this.deps.latency.markSegmentFinalized(segmentId, result.passes);
          this.dispatch({ type: 'TRANSLATED', segmentId, translatedText: result.text, generation });
          this.deps.latency.markTranslationRendered(segmentId);
          this.deps.onTranslated?.(segmentId, result.text, pair);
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
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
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
    this.dispatch({ type: 'SWITCH_PAIR', pair });
    const generation = this.state.generation;
    this.engine = this.deps.getAsrEngine(pair, generation, this.wireCallbacks(pair, generation));
    await this.engine.reset();
  }

  dispose(): void {
    this.engine?.dispose();
    this.engine = null;
  }
}
