/**
 * Latency instrumentation for the AC-11 budgets:
 *  - partial caption: audio spoken -> partial caption rendered  (budget <= 1.0 s)
 *  - translated caption: segment end -> translated caption rendered
 *    (budget p50 <= 2.5 s, p95 <= 4 s)
 *
 * QA drives these hooks in instrumented sessions; the report is exposed on
 * window.__latencyReport (see src/app/App.tsx) after each measurement.
 */

export interface PartialLatency {
  segmentId: string;
  ms: number;
}

export interface TranslationLatency {
  segmentId: string;
  /** Total segment-end -> rendered translation. */
  ms: number;
  /** Per-pass breakdown (1 pass for direct pairs, 2 for the English pivot). */
  passes: number;
}

export interface LatencyReport {
  partialLatencies: PartialLatency[];
  translationLatencies: TranslationLatency[];
  partialP50Ms: number | null;
  partialP95Ms: number | null;
  translationP50Ms: number | null;
  translationP95Ms: number | null;
  partialBudgetMs: number;
  translationP50BudgetMs: number;
  translationP95BudgetMs: number;
}

export const PARTIAL_BUDGET_MS = 1_000;
export const TRANSLATION_P50_BUDGET_MS = 2_500;
export const TRANSLATION_P95_BUDGET_MS = 4_000;

/**
 * Issue #24 (AC-4): bounded recent window per series. A multi-hour session
 * must not accumulate one entry per segment forever; percentiles are computed
 * over the most recent LATENCY_SERIES_CAP measurements per series.
 */
export const LATENCY_SERIES_CAP = 500;

/** Drop the oldest entries of a Map until it holds at most `cap` keys. */
function pruneMapOldest<V>(map: Map<string, V>, cap: number): void {
  while (map.size > cap) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

/** Drop the oldest entries of an array until it holds at most `cap` items. */
function pruneArrayOldest<T>(arr: T[], cap: number): void {
  if (arr.length > cap) arr.splice(0, arr.length - cap);
}

/** Pure percentile helper (nearest-rank, values sorted ascending). */
export function percentile(sortedValues: number[], p: number): number | null {
  if (sortedValues.length === 0) return null;
  if (sortedValues.length === 1) return sortedValues[0];
  const rank = Math.ceil((p / 100) * sortedValues.length);
  return sortedValues[Math.min(rank, sortedValues.length) - 1];
}

export function meetsBudget(report: LatencyReport): boolean {
  const partialOk =
    report.partialP50Ms === null || report.partialP50Ms <= report.partialBudgetMs;
  const p50 = report.translationP50Ms;
  const p95 = report.translationP95Ms;
  const translationOk =
    (p50 === null || p50 <= report.translationP50BudgetMs) &&
    (p95 === null || p95 <= report.translationP95BudgetMs);
  return partialOk && translationOk;
}

export interface PassTiming {
  from: string;
  to: string;
  ms: number;
}

export class LatencyRecorder {
  private readonly speechAt = new Map<string, number>();
  private readonly segmentEndAt = new Map<string, number>();
  private readonly partials: PartialLatency[] = [];
  private readonly translations: TranslationLatency[] = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  /**
   * Call when the audio for a segment is being spoken (per audio chunk).
   * timestampMs may come from the AudioContext clock (same origin as
   * performance.now); omit it to stamp with the recorder clock.
   */
  markAudioSpoken(segmentId: string, timestampMs?: number): void {
    if (!this.speechAt.has(segmentId)) {
      this.speechAt.set(segmentId, timestampMs ?? this.now());
      // Issue #24 (AC-4): per-segment bookkeeping stays bounded — the marks
      // of ancient segments (long since measured or never rendered) are
      // evicted oldest-first.
      pruneMapOldest(this.speechAt, LATENCY_SERIES_CAP * 2);
    }
  }

  /** Call when a partial hypothesis is rendered (AC-5). */
  markPartialRendered(segmentId: string): void {
    const spoken = this.speechAt.get(segmentId);
    if (spoken !== undefined) {
      this.partials.push({ segmentId, ms: this.now() - spoken });
      pruneArrayOldest(this.partials, LATENCY_SERIES_CAP);
    }
  }

  /** Call when the ASR utterance segment closes (AC-6 start of MT budget). */
  markSegmentFinalized(segmentId: string, passTimings: PassTiming[] = []): void {
    this.segmentEndAt.set(segmentId, this.now());
    pruneMapOldest(this.segmentEndAt, LATENCY_SERIES_CAP * 2);
    // Pass timings are attached when the translation renders; store them here.
    this.pendingPasses.set(segmentId, passTimings);
    pruneMapOldest(this.pendingPasses, LATENCY_SERIES_CAP * 2);
  }

  private readonly pendingPasses = new Map<string, PassTiming[]>();

  /** Call when the translated caption is rendered (AC-6). */
  markTranslationRendered(segmentId: string): void {
    const end = this.segmentEndAt.get(segmentId);
    if (end === undefined) return;
    this.translations.push({
      segmentId,
      ms: this.now() - end,
      passes: this.pendingPasses.get(segmentId)?.length ?? 0,
    });
    pruneArrayOldest(this.translations, LATENCY_SERIES_CAP);
    // Consumed bookkeeping is freed immediately.
    this.segmentEndAt.delete(segmentId);
    this.pendingPasses.delete(segmentId);
  }

  /** Expose per-pass MT timings so QA can measure the two-pass pivot separately (AC-7). */
  getPassTimings(): PassTiming[] {
    return [...this.pendingPasses.values()].flat();
  }

  getReport(): LatencyReport {
    const sortedPartials = this.partials.map((p) => p.ms).sort((a, b) => a - b);
    const sortedTranslations = this.translations.map((t) => t.ms).sort((a, b) => a - b);
    return {
      partialLatencies: [...this.partials],
      translationLatencies: [...this.translations],
      partialP50Ms: percentile(sortedPartials, 50),
      partialP95Ms: percentile(sortedPartials, 95),
      translationP50Ms: percentile(sortedTranslations, 50),
      translationP95Ms: percentile(sortedTranslations, 95),
      partialBudgetMs: PARTIAL_BUDGET_MS,
      translationP50BudgetMs: TRANSLATION_P50_BUDGET_MS,
      translationP95BudgetMs: TRANSLATION_P95_BUDGET_MS,
    };
  }

  reset(): void {
    this.speechAt.clear();
    this.segmentEndAt.clear();
    this.partials.length = 0;
    this.translations.length = 0;
    this.pendingPasses.clear();
  }
}
