/** AC-11: latency instrumentation hooks and budget evaluation. */
import { describe, expect, it } from 'vitest';
import {
  LatencyRecorder,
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
