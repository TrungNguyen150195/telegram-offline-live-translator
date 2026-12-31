// Issue #11 — on-device diarization heuristics (AC-1, AC-3, AC-5, AC-6, D1-D3):
// pitch/energy clustering on the single captured mono 16 kHz stream, max 4
// speakers with overflow merge, deterministic labels, persistence helpers.
// Pure signal processing — no browser APIs, no model pack, no network.
import { describe, expect, it, vi } from 'vitest';
import {
  createDiarizer,
  DIARIZATION_STORAGE_KEY,
  estimatePitch,
  featureDistance,
  MAX_SPEAKERS,
  readDiarizationEnabled,
  writeDiarizationEnabled,
  type SegmentFeatures,
} from '../src/asr/diarization';

const SR = 16_000;

/** Pure sine tone (a strongly voiced signal — autocorrelation confidence ~1). */
function tone(freqHz: number, seconds: number, amp = 0.3): Float32Array {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / SR);
  return out;
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe('estimatePitch (autocorrelation F0)', () => {
  it('recovers the fundamental of a pure tone', () => {
    const p = estimatePitch(tone(120, 0.032), SR)!;
    expect(p.pitchHz).toBeGreaterThan(115);
    expect(p.pitchHz).toBeLessThan(126);
    expect(p.confidence).toBeGreaterThan(0.5);
  });

  it('returns null for digital silence (unvoiced)', () => {
    expect(estimatePitch(new Float32Array(512), SR)).toBeNull();
  });

  it('returns null for white noise (no periodicity -> unvoiced)', () => {
    const noise = new Float32Array(1024);
    for (let i = 0; i < noise.length; i++) noise[i] = (Math.random() - 0.5) * 0.6;
    expect(estimatePitch(noise, SR)).toBeNull();
  });
});

describe('createDiarizer (signal heuristics on the ONE shared stream)', () => {
  it('separates two speakers by pitch and keeps labels stable (AC-1, AC-3)', () => {
    const d = createDiarizer();
    d.observe(tone(120, 1), 0); // speaker A (low pitch)
    expect(d.assign(0, 1000)).toBe(1);
    d.observe(tone(220, 1), 1000); // speaker B (high pitch)
    expect(d.assign(1000, 2000)).toBe(2);
    d.observe(tone(120, 1), 2000); // speaker A again
    expect(d.assign(2000, 3000)).toBe(1); // same label as before (AC-3)
    d.observe(tone(220, 1), 3000);
    expect(d.assign(3000, 4000)).toBe(2);
  });

  it('labels come from the segment time window (not the whole session)', () => {
    const d = createDiarizer();
    d.observe(tone(120, 1), 0);
    expect(d.assign(0, 1000)).toBe(1); // speaker A labeled first
    d.observe(tone(220, 1), 1000);
    // A window inside B's audio must yield B's label, not A's.
    expect(d.assign(1100, 1900)).toBe(2);
  });

  it('returns null when nothing has been observed (graceful, AC-6)', () => {
    const d = createDiarizer();
    expect(d.assign(0, 1000)).toBeNull();
  });

  it('tolerates chunk sizes that do not align to the frame size', () => {
    const d = createDiarizer();
    // 137-sample chunks (odd size), same 120 Hz content.
    const t = tone(120, 1);
    for (let off = 0, ts = 0; off < t.length; off += 137, ts += (137 / SR) * 1000) {
      d.observe(t.subarray(off, Math.min(off + 137, t.length)), ts);
    }
    expect(d.assign(0, 1000)).toBe(1);
  });

  it('reset() drops evidence and profiles (labels may restart, AC-3)', () => {
    const d = createDiarizer();
    d.observe(tone(120, 1), 0);
    expect(d.assign(0, 1000)).toBe(1);
    d.reset();
    expect(d.assign(0, 1000)).toBeNull(); // no evidence after reset
    d.observe(tone(220, 1), 0);
    expect(d.assign(0, 1000)).toBe(1); // first speaker of the new session
  });

  it('overflow: the 5th distinct speaker merges into the closest label (max 4, D2)', () => {
    const d = createDiarizer();
    // Pitch ladder with >threshold gaps; the 5th (150 Hz) sits between the
    // 2nd (110 Hz) and 3rd (185 Hz) profiles.
    const pitches = [65, 110, 185, 310, 150];
    const labels: number[] = [];
    let ts = 0;
    for (const f of pitches) {
      d.observe(tone(f, 1), ts);
      labels.push(d.assign(ts, ts + 1000)!);
      ts += 1000;
    }
    expect(labels.slice(0, 4)).toEqual([1, 2, 3, 4]);
    expect(labels[4]).toBeGreaterThanOrEqual(1);
    expect(labels[4]).toBeLessThanOrEqual(MAX_SPEAKERS);
    expect(labels[4]).not.toBe(5); // merged, never a 5th label
  });

  it('unvoiced-only evidence degrades to an energy-only match, never a crash', () => {
    const d = createDiarizer();
    d.observe(tone(120, 1), 0); // establish speaker 1
    // White noise: no periodicity -> unvoiced frames -> energy-only distance.
    const noise = new Float32Array(SR);
    for (let i = 0; i < noise.length; i++) noise[i] = (Math.random() - 0.5) * 0.6;
    d.observe(noise, 1000);
    expect(() => d.assign(1000, 2000)).not.toThrow();
    const label = d.assign(1000, 2000);
    expect(label).toBeGreaterThanOrEqual(1);
    expect(label).toBeLessThanOrEqual(MAX_SPEAKERS);
  });

  it('is deterministic: the same stream produces the same labels', () => {
    const run = () => {
      const d = createDiarizer();
      d.observe(tone(130, 1), 0);
      d.observe(tone(210, 1), 1000);
      d.observe(tone(130, 1), 2000);
      return [d.assign(0, 1000), d.assign(1000, 2000), d.assign(2000, 3000)];
    };
    expect(run()).toEqual(run());
  });
});

describe('featureDistance (log-scale matching)', () => {
  const feats = (over: Partial<SegmentFeatures> = {}): SegmentFeatures => ({
    pitchHz: 120,
    energy: 0.2,
    zcr: 0.02,
    f0Spread: 0.05,
    ...over,
  });

  it('identical features have zero distance', () => {
    expect(featureDistance(feats(), feats())).toBe(0);
  });

  it('typical male/female pitch centroids are far apart', () => {
    const d = featureDistance(feats(), { ...feats(), pitchHz: 220 });
    expect(d).toBeGreaterThan(0.5); // distinct speakers
  });

  it('natural F0 variation of ONE speaker stays within the same-speaker band', () => {
    const d = featureDistance(feats(), { ...feats(), pitchHz: 155, f0Spread: 0.06 });
    expect(d).toBeLessThan(0.35);
  });

  it('null pitch falls back to energy only (and a 4x loudness cap bounds it)', () => {
    const d = featureDistance(
      { ...feats(), pitchHz: null, zcr: 0 },
      { ...feats(), pitchHz: 120, zcr: 0, energy: 0.05 },
    );
    expect(d).toBeCloseTo(Math.log(4), 4); // capped at a 4x ratio
  });
});

describe('similar-pitch separation + over-split bound (issue #14, AC-7/AC-8)', () => {
  it('two similar-pitched voices (~190 vs ~235 Hz) get DISTINCT labels (AC-7)', () => {
    const d = createDiarizer();
    d.observe(tone(190, 1), 0);
    expect(d.assign(0, 1000)).toBe(1);
    d.observe(tone(235, 1), 1000);
    expect(d.assign(1000, 2000)).toBe(2); // merged under the old threshold
    d.observe(tone(190, 1), 2000);
    expect(d.assign(2000, 3000)).toBe(1); // still stable
  });

  it('a single speaker with natural F0 drift yields at most 2 labels over 10 segments (AC-8)', () => {
    const d = createDiarizer();
    // F0 wanders 120 -> 145 -> 120 Hz (about +/-10% around the centroid);
    // every segment must map to (at most) the small label set.
    const drift = [120, 128, 135, 142, 145, 138, 130, 124, 120, 126];
    const labels = new Set<number>();
    for (let i = 0; i < drift.length; i++) {
      d.observe(tone(drift[i], 1), i * 1000);
      d.assign(i * 1000, i * 1000 + 1000); // eslint-disable-line @typescript-eslint/no-unused-expressions
      labels.add(d.assign(i * 1000, i * 1000 + 1000)!);
    }
    expect(labels.size).toBeLessThanOrEqual(2);
    expect(labels.size).toBeGreaterThanOrEqual(1);
  });
});

describe('diarization toggle persistence (D1: default ON, diarization.v1 namespace)', () => {
  it('defaults ON when nothing is persisted', () => {
    expect(readDiarizationEnabled(memoryStorage())).toBe(true);
    expect(readDiarizationEnabled(null)).toBe(true); // storage unavailable
  });

  it('reads the persisted OFF state and writes under the dedicated key', () => {
    const storage = memoryStorage();
    expect(readDiarizationEnabled(storage)).toBe(true);
    writeDiarizationEnabled(false, storage);
    expect(storage.getItem(DIARIZATION_STORAGE_KEY)).toBe('off');
    expect(readDiarizationEnabled(storage)).toBe(false);
    writeDiarizationEnabled(true, storage);
    expect(readDiarizationEnabled(storage)).toBe(true);
  });

  it('storage failures never crash the reader/writer', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readDiarizationEnabled(broken)).toBe(true);
    expect(() => writeDiarizationEnabled(false, broken)).not.toThrow();
  });

  it('never touches other namespaces (spy)', () => {
    const storage = memoryStorage();
    const spy = vi.spyOn(storage, 'setItem');
    writeDiarizationEnabled(false, storage);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(DIARIZATION_STORAGE_KEY, 'off');
  });
});
