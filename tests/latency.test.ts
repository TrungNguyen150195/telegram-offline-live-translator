/** AC-11: latency instrumentation hooks and budget evaluation. */
import { describe, expect, it } from 'vitest';
import {
  LatencyRecorder,
  LATENCY_SERIES_CAP,
  meetsBudget,
  percentile,
  PARTIAL_BUDGET_MS,
} from '../src/shared/latency';

function recorderWithControlledClock() {
  let t = 0;
  const recorder = new LatencyRecorder(() => t);
  return {
    recorder,
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}

describe('LatencyRecorder', () => {
  it('measures audio-spoken -> partial-rendered (AC-5/AC-11)', () => {
    const { recorder, advance } = recorderWithControlledClock();
    recorder.markAudioSpoken('s1', 0);
    advance(800);
    recorder.markPartialRendered('s1');
    expect(recorder.getReport().partialLatencies).toEqual([{ segmentId: 's1', ms: 800 }]);
    expect(recorder.getReport().partialP50Ms).toBe(800);
  });

  it('measures segment-end -> translated-rendered (AC-6/AC-11)', () => {
    const { recorder, advance } = recorderWithControlledClock();
    recorder.markSegmentFinalized('s1', [{ from: 'de', to: 'en', ms: 100 }]);
    advance(2400);
    recorder.markTranslationRendered('s1');
    const report = recorder.getReport();
    expect(report.translationP50Ms).toBe(2400);
    expect(report.translationLatencies[0].passes).toBe(1);
  });

  it('partial latency uses the earliest spoken mark per segment', () => {
    const { recorder, advance } = recorderWithControlledClock();
    recorder.markAudioSpoken('s1', 0);
    advance(100);
    recorder.markAudioSpoken('s1', 100); // later chunk must not reset the mark
    advance(400);
    recorder.markPartialRendered('s1');
    expect(recorder.getReport().partialP50Ms).toBe(500);
  });

  it('partial latency within 1.0 s budget passes (AC-11)', () => {
    const { recorder, advance } = recorderWithControlledClock();
    recorder.markAudioSpoken('s1', 0);
    advance(PARTIAL_BUDGET_MS - 1);
    recorder.markPartialRendered('s1');
    expect(recorder.getReport().partialP50Ms).toBeLessThanOrEqual(PARTIAL_BUDGET_MS);
    expect(meetsBudget(recorder.getReport())).toBe(true);
  });

  it('exceeding a budget fails meetsBudget (AC-11)', () => {
    const { recorder, advance } = recorderWithControlledClock();
    recorder.markSegmentFinalized('s1');
    advance(4100);
    recorder.markTranslationRendered('s1');
    expect(meetsBudget(recorder.getReport())).toBe(false);
  });

  it('records pass timings for the two-pass pivot separately (AC-7)', () => {
    const { recorder } = recorderWithControlledClock();
    recorder.markSegmentFinalized('s1', [
      { from: 'de', to: 'en', ms: 120 },
      { from: 'en', to: 'vi', ms: 150 },
    ]);
    expect(recorder.getPassTimings()).toEqual([
      { from: 'de', to: 'en', ms: 120 },
      { from: 'en', to: 'vi', ms: 150 },
    ]);
  });

  it('ignores translation renders without a finalized segment', () => {
    const { recorder } = recorderWithControlledClock();
    recorder.markTranslationRendered('ghost');
    expect(recorder.getReport().translationLatencies).toEqual([]);
  });

  it('reset clears all marks', () => {
    const { recorder, advance } = recorderWithControlledClock();
    recorder.markSegmentFinalized('s1');
    advance(10);
    recorder.markTranslationRendered('s1');
    recorder.reset();
    expect(recorder.getReport().translationLatencies).toEqual([]);
  });
});

describe('percentile', () => {
  it('nearest-rank p50/p95', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile([], 50)).toBeNull();
    expect(percentile([7], 95)).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// Issue #24 (AC-4): the recorder stays bounded over arbitrarily long
// sessions while p50/p95 remain correct within the retained window.
// ---------------------------------------------------------------------------
describe('LatencyRecorder bounded window (issue #24, AC-4)', () => {
  it('caps each series at LATENCY_SERIES_CAP measurements, oldest evicted', () => {
    const { recorder, advance } = recorderWithControlledClock();
    for (let i = 0; i < 1200; i++) {
      recorder.markAudioSpoken(`p${i}`, 0);
      advance(1);
      recorder.markPartialRendered(`p${i}`); // ms == 1 per segment
      recorder.markSegmentFinalized(`t${i}`);
      advance(10);
      recorder.markTranslationRendered(`t${i}`); // ms == 10 per segment
    }
    const report = recorder.getReport();
    expect(report.partialLatencies).toHaveLength(LATENCY_SERIES_CAP);
    expect(report.translationLatencies).toHaveLength(LATENCY_SERIES_CAP);
    // Retained window = segments 700..1199 -> ms values 1..1 (partial), and
    // the array holds the LAST 500 measurements.
    expect(report.partialLatencies[0].segmentId).toBe('p700');
    expect(report.partialLatencies[499].segmentId).toBe('p1199');
  });

  it('p50/p95 stay correct over the retained recent window', () => {
    const { recorder, advance } = recorderWithControlledClock();
    // Partials: every segment renders 1 tick after its (stamped-at-0) mark,
    // so measurement i has ms == i + 1.
    for (let i = 0; i < 1200; i++) {
      recorder.markAudioSpoken(`p${i}`, 0);
      advance(1);
      recorder.markPartialRendered(`p${i}`);
    }
    // Translations: segment i is finalized then renders after i+1 ticks,
    // so measurement i has ms == i + 1.
    for (let i = 0; i < 1200; i++) {
      recorder.markSegmentFinalized(`t${i}`);
      advance(i + 1);
      recorder.markTranslationRendered(`t${i}`);
    }
    const report = recorder.getReport();
    // Retained window holds ms 701..1200 (the last 500 of each series):
    // nearest-rank p50 over 500 sorted values = 250th = 950; p95 = 475th = 1175.
    expect(report.partialP50Ms).toBe(950);
    expect(report.partialP95Ms).toBe(1175);
    expect(report.translationP50Ms).toBe(950);
    expect(report.translationP95Ms).toBe(1175);
  });

  it('per-segment bookkeeping Maps stay bounded', () => {
    const { recorder } = recorderWithControlledClock();
    for (let i = 0; i < 1200; i++) {
      recorder.markAudioSpoken(`p${i}`, 0);
      recorder.markPartialRendered(`p${i}`);
      recorder.markSegmentFinalized(`t${i}`); // never rendered -> map entry lingers
    }
    const internals = recorder as unknown as {
      speechAt: Map<string, number>;
      segmentEndAt: Map<string, number>;
      pendingPasses: Map<string, unknown>;
    };
    expect(internals.speechAt.size).toBeLessThanOrEqual(LATENCY_SERIES_CAP * 2);
    expect(internals.segmentEndAt.size).toBeLessThanOrEqual(LATENCY_SERIES_CAP * 2);
    expect(internals.pendingPasses.size).toBeLessThanOrEqual(LATENCY_SERIES_CAP * 2);
    // Consumed marks are freed as soon as they are rendered.
    recorder.markSegmentFinalized('done');
    recorder.markTranslationRendered('done');
    expect(internals.segmentEndAt.has('done')).toBe(false);
    expect(internals.pendingPasses.has('done')).toBe(false);
  });

  it('short sessions are unchanged (non-regression)', () => {
    const { recorder, advance } = recorderWithControlledClock();
    recorder.markAudioSpoken('s1', 0);
    advance(800);
    recorder.markPartialRendered('s1');
    recorder.markSegmentFinalized('s1', [{ from: 'de', to: 'en', ms: 100 }]);
    advance(2400);
    recorder.markTranslationRendered('s1');
    const report = recorder.getReport();
    expect(report.partialLatencies).toHaveLength(1);
    expect(report.translationLatencies).toHaveLength(1);
    expect(report.translationLatencies[0].passes).toBe(1);
    expect(meetsBudget(report)).toBe(true);
  });
});
