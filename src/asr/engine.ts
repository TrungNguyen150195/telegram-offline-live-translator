/**
 * ASR engine abstraction. The TinyASR WASM build plugs in behind this
 * interface; unit tests and CI use MockAsrEngine so no mic or model
 * downloads are needed (AC-3..AC-5 tested headless).
 */
import type { Lang } from '../shared/types';

export interface AsrEngine {
  readonly language: Lang;
  /** Feed PCM samples (mono float32, engine sample rate). */
  feed(samples: Float32Array, timestampMs: number): void;
  /** Drop partial hypothesis state (used on language switch, AC-8). */
  reset(): Promise<void>;
  /**
   * Issue #69 Part 2 (AC-RO-4, OPTIONAL seam — engines may omit it): flush
   * the OPEN segment through the engine's existing finish protocol and
   * resolve once the flushed FINALs have been delivered to the callbacks
   * (so they finalize/translate/persist exactly once through the normal
   * path). Used ONLY by the silent rollover (bounded wait in the pipeline);
   * stop/dispose keep their existing semantics. Engines without a flush
   * degrade to an immediate swap.
   */
  flush?(): Promise<void>;
  dispose(): void;
}

export interface AsrCallbacks {
  /**
   * Issue #69 Part 3 (AC-ST-2, ADDITIVE): `stableText` is the stable (`open`)
   * part of a tinyasr partial hypothesis when the engine can split it from
   * the unstable tail — `undefined` when the engine provides no split (the
   * MockAsrEngine and any engine keeping the old two-arg signature), in
   * which case every consumer degrades to the full-text rendering.
   */
  onPartial(segmentId: string, text: string, timestampMs: number, stableText?: string): void;
  /**
   * Issue #53: startMs/endMs are the tinyasr word-timestamp bounds, forwarded
   * AS REPORTED — null when the engine could not derive them (the pipeline's
   * fragment-duration gate must see "unknown", never a mixed-clock fallback).
   * Engines that cannot timestamp pass null; the mock passes real clocks.
   */
  onFinal(segmentId: string, text: string, startMs: number | null, endMs: number | null): void;
}

let segmentCounter = 0;
export function nextSegmentId(): string {
  segmentCounter += 1;
  return `seg-${segmentCounter}`;
}

/**
 * Deterministic mock engine for tests/dev without WASM models:
 * emits a scripted partial hypothesis per fed chunk and finalizes when a
 * chunk marked `final` arrives (simulating utterance endpointing).
 */
export class MockAsrEngine implements AsrEngine {
  private segmentId = nextSegmentId();
  private readonly partialTexts: string[];

  constructor(
    public readonly language: Lang,
    private readonly cb: AsrCallbacks,
    partialTexts: string[] = ['hal', 'hallo w', 'hallo welt'],
    private now: () => number = () => performance.now(),
  ) {
    this.partialTexts = partialTexts;
  }

  feed(samples: Float32Array, timestampMs: number): void {
    if (samples.length === 0) return;
    const isFinal = samples[samples.length - 1] === 1;
    // Advance the scripted hypothesis so the partial-caption UI path is
    // exercised in dev/demo (AC-5); index capped at the last script entry.
    const idx = Math.min(this.feedCount, this.partialTexts.length - 1);
    this.feedCount += 1;
    if (!isFinal) {
      this.cb.onPartial(this.segmentId, this.partialTexts[idx], timestampMs);
    } else {
      this.cb.onFinal(this.segmentId, this.partialTexts[idx], timestampMs, this.now());
      this.segmentId = nextSegmentId();
      this.feedCount = 0;
    }
  }

  private feedCount = 0;

  async reset(): Promise<void> {
    this.segmentId = nextSegmentId();
  }

  dispose(): void {
    /* nothing to free in the mock */
  }
}
