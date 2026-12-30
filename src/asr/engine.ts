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
  dispose(): void;
}

export interface AsrCallbacks {
  onPartial(segmentId: string, text: string, timestampMs: number): void;
  onFinal(segmentId: string, text: string, startMs: number, endMs: number): void;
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
    const idx = Math.min(this.partialTexts.length - 1, 0);
    if (!isFinal) {
      this.cb.onPartial(this.segmentId, this.partialTexts[idx], timestampMs);
    } else {
      this.cb.onFinal(this.segmentId, this.partialTexts[this.partialTexts.length - 1], timestampMs, this.now());
      this.segmentId = nextSegmentId();
    }
  }

  async reset(): Promise<void> {
    this.segmentId = nextSegmentId();
  }

  dispose(): void {
    /* nothing to free in the mock */
  }
}
