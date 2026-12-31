/**
 * On-device speaker diarization (issue #11): signal heuristics on the ONE
 * captured mono 16 kHz PCM stream — pitch (autocorrelation F0) + energy,
 * clustered into at most MAX_SPEAKERS distinct speaker profiles.
 *
 * Design decisions (confirmed in .agents/work/issue-11/handoff.md):
 *  - NO model pack, NO consent flow, nothing added to requiredPackIds
 *    (AC-5 is satisfied vacuously: no diarization pack exists). Pure
 *    signal processing runs on the samples the pipeline already receives.
 *  - Zero network: every input is a PcmChunk from the shared mic (AC-6).
 *  - Max 4 distinct speakers; overflow merges into the CLOSEST existing
 *    profile (labels stay Speaker 1–4, no crash) — decision D2.
 *  - A segment always gets exactly one (dominant) label; overlapping or
 *    mid-segment speaker changes are never split (one label per segment).
 *  - Failure/degradation: no usable audio features -> assign() returns
 *    null and the caption simply renders without a label (graceful, AC-6).
 *
 * The heuristics are intentionally simple and deterministic (same PCM ->
 * same labels): per 32 ms frame estimate (energy, F0); a segment's
 * aggregate features (median F0 of voiced frames, mean energy) are matched
 * against speaker centroids by log-scale distance. The same acoustic
 * profile always maps to the same label within a session (AC-3); the
 * diarizer is reset on Start / pair switch (labels may restart, AC-3/AC-16).
 *
 * Pure TypeScript, no browser APIs — injectable into the pipeline exactly
 * like the other seams and unit-testable headless.
 */

/** Maximum distinct speakers per session (decision D2, issue #11). */
export const MAX_SPEAKERS = 4;

/** Persisted toggle key — dedicated namespace, never transcripts/models. */
export const DIARIZATION_STORAGE_KEY = 'diarization.v1';

/** Storage view (subset of localStorage; injectable in tests). */
export interface DiarizationStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Read the persisted diarization toggle. Default ON (decision D1). */
export function readDiarizationEnabled(storage: DiarizationStorage | null | undefined): boolean {
  try {
    const raw = storage?.getItem(DIARIZATION_STORAGE_KEY);
    if (raw === null || raw === undefined) return true; // default ON
    return raw === 'on';
  } catch {
    return true; // storage unavailable: session-only default
  }
}

/** Persist the diarization toggle (best-effort; never crashes). */
export function writeDiarizationEnabled(
  on: boolean,
  storage: DiarizationStorage | null | undefined,
): void {
  try {
    storage?.setItem(DIARIZATION_STORAGE_KEY, on ? 'on' : 'off');
  } catch {
    /* persistence unavailable: keep session state */
  }
}

/**
 * Frame size for feature extraction (64 ms @ 16 kHz = 1024 samples): long
 * enough to resolve the low end of the F0 range (60 Hz needs ~3+ periods
 * inside the window for reliable autocorrelation).
 */
export const FRAME_SAMPLES = 1024;

/** Human F0 range @ 16 kHz (lags 40..267 samples). */
const MIN_PITCH_HZ = 60;
const MAX_PITCH_HZ = 400;
/** Autocorrelation peak below this confidence => unvoiced frame (noise/silence). */
const MIN_VOICED_CONFIDENCE = 0.5;

/** Aggregate acoustic features of one finalized (or in-flight) segment. */
export interface SegmentFeatures {
  /** Median F0 of voiced frames in Hz; null when nothing voiced. */
  pitchHz: number | null;
  /** Mean frame RMS energy. */
  energy: number;
  /** Mean frame zero-crossing rate (0..1) — timbre cue (issue #14, AC-9). */
  zcr: number;
  /** Relative F0 spread (std/median of voiced frames, 0 when degenerate). */
  f0Spread: number;
}

export interface Diarizer {
  /** Feed one captured PCM chunk (mono, 16 kHz) — the same stream the ASR gets. */
  observe(samples: Float32Array, timestampMs: number): void;
  /**
   * Assign the speaker label (1..MAX_SPEAKERS) for the segment covering
   * [startMs, endMs]. Returns null when there is no usable audio evidence
   * (nothing observed yet) — the caption then renders without a label.
   */
  assign(startMs: number, endMs: number): number | null;
  /** Drop all observations + profiles (Start / pair switch: labels restart). */
  reset(): void;
}

export interface DiarizerOptions {
  /** PCM sample rate (default 16_000, the ASR capture rate). */
  sampleRate?: number;
}

interface Frame {
  /** Frame START time in ms. */
  timestampMs: number;
  pitchHz: number | null;
  energy: number;
  /** Zero-crossing rate of the frame (0..1, issue #14 timbre cue). */
  zcr: number;
}

interface SpeakerProfile {
  pitchHz: number | null;
  energy: number;
  /** Mean zero-crossing rate of the merged segments (issue #14, AC-9). */
  zcr: number;
  /** Relative F0 spread of the merged segments (issue #14, AC-9). */
  f0Spread: number;
  /** Number of segments merged into this profile (running centroid). */
  count: number;
}

/** Log-scale distance between a segment's features and a speaker centroid. */
export function featureDistance(f: SegmentFeatures, p: SegmentFeatures): number {
  const eps = 1e-6;
  const dEnergy = clampLog((f.energy + eps) / (p.energy + eps));
  if (f.pitchHz === null || p.pitchHz === null) return dEnergy; // energy-only fallback
  const dZcr = clampLog((f.zcr + eps) / (p.zcr + eps));
  return Math.abs(Math.log(f.pitchHz / p.pitchHz)) + ZCR_WEIGHT * dZcr + 0.3 * dEnergy;
}

function clampLog(ratio: number): number {
  // Cap at a 4x energy ratio so one loud utterance cannot dominate.
  const r = Math.min(Math.max(ratio, 0.25), 4);
  return Math.abs(Math.log(r));
}

/**
 * Is a segment with these features the SAME speaker as the profile? Pitch is
 * the primary cue (a male ~120 Hz vs female ~220 Hz centroid differs by
 * ln(1.83) ≈ 0.6, while one speaker's natural F0 variation stays under
 * ~0.25); energy contributes with a lower weight.
 */
const SAME_SPEAKER_THRESHOLD = 0.35;
/**
 * Weight of the zero-crossing-rate term (issue #14, AC-9): the ZCR carries
 * the timbre information that F0 cannot (same-pitch voices differ here).
 * Full weight (1.0) — measured against the threshold it keeps natural
 * single-speaker drift (>4x smaller) firmly inside the same-speaker band
 * while genuinely different voices split.
 */
const ZCR_WEIGHT = 1.0;

/**
 * Estimate the fundamental frequency of one frame via normalized
 * autocorrelation. Returns null for unvoiced/silent frames.
 */
export function estimatePitch(
  frame: Float32Array,
  sampleRate: number,
): { pitchHz: number; confidence: number } | null {
  const n = frame.length;
  // Remove DC.
  let mean = 0;
  for (let i = 0; i < n; i++) mean += frame[i];
  mean /= n;
  let r0 = 0;
  const centered = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    centered[i] = frame[i] - mean;
    r0 += centered[i] * centered[i];
  }
  if (r0 < 1e-9) return null; // digital silence

  const minLag = Math.max(2, Math.floor(sampleRate / MAX_PITCH_HZ));
  const maxLag = Math.min(n - 1, Math.ceil(sampleRate / MIN_PITCH_HZ));
  if (maxLag <= minLag) return null;

  let bestLag = -1;
  let bestR = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let r = 0;
    for (let i = 0; i + lag < n; i++) r += centered[i] * centered[i + lag];
    const norm = r / r0;
    if (norm > bestR) {
      bestR = norm;
      bestLag = lag;
    }
  }
  if (bestLag < 0 || bestR < MIN_VOICED_CONFIDENCE) return null;
  return { pitchHz: sampleRate / bestLag, confidence: bestR };
}

/**
 * Create the production diarizer. Pure on-device signal processing on the
 * PcmChunks the pipeline already receives — zero network (AC-6), zero new
 * dependencies, no model pack (decision D3 / AC-5).
 */
export function createDiarizer(options: DiarizerOptions = {}): Diarizer {
  const sampleRate = options.sampleRate ?? 16_000;
  const frameMs = (FRAME_SAMPLES / sampleRate) * 1000;

  let buffer = new Float32Array(0);
  let nextFrameMs = 0; // capture-timeline position of the next frame to extract
  const frames: Frame[] = [];
  const profiles: SpeakerProfile[] = [];
  const MAX_FRAMES = 2000; // ~128 s of rolling evidence; bounded memory

  function pushFrame(frame: Float32Array, timestampMs: number): void {
    let energy = 0;
    for (let i = 0; i < frame.length; i++) energy += frame[i] * frame[i];
    energy = Math.sqrt(energy / frame.length);
    // Zero-crossing rate (issue #14, AC-9): fraction of consecutive-sample
    // sign changes — a cheap timbre cue that separates same-F0 voices.
    let crossings = 0;
    for (let i = 1; i < frame.length; i++) {
      if ((frame[i - 1] < 0) !== (frame[i] < 0)) crossings += 1;
    }
    const pitch = estimatePitch(frame, sampleRate);
    frames.push({ timestampMs, pitchHz: pitch?.pitchHz ?? null, energy, zcr: crossings / (frame.length - 1) });
    if (frames.length > MAX_FRAMES) frames.shift();
  }

  function aggregate(windowFrames: Frame[]): SegmentFeatures | null {
    if (windowFrames.length === 0) return null;
    const pitches = windowFrames
      .map((f) => f.pitchHz)
      .filter((p): p is number => p !== null)
      .sort((a, b) => a - b);
    const pitchHz = pitches.length > 0 ? pitches[Math.floor(pitches.length / 2)] : null;
    let energy = 0;
    for (const f of windowFrames) energy += f.energy;
    // Relative F0 spread (issue #14, AC-9 tie-breaker): std-dev / median of
    // the voiced pitches — 0 for a rock-stable voice, larger for wobbly F0.
    let f0Spread = 0;
    if (pitches.length >= 2) {
      const median = pitchHz ?? 0;
      if (median > 0) {
        const variance =
          pitches.reduce((acc, p) => acc + (p - median) * (p - median), 0) / pitches.length;
        f0Spread = Math.sqrt(variance) / median;
      }
    }
    // Mean zero-crossing rate across the window (issue #14, AC-9).
    let zcr = 0;
    for (const f of windowFrames) zcr += f.zcr;
    return { pitchHz, energy: energy / windowFrames.length, zcr: zcr / windowFrames.length, f0Spread };
  }

  function matchOrCreate(f: SegmentFeatures): number {
    if (profiles.length === 0) {
      profiles.push({ pitchHz: f.pitchHz, energy: f.energy, zcr: f.zcr, f0Spread: f.f0Spread, count: 1 });
      return 1;
    }
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < profiles.length; i++) {
      const d = featureDistance(f, profiles[i]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    if (bestDist > SAME_SPEAKER_THRESHOLD && profiles.length < MAX_SPEAKERS) {
      profiles.push({ pitchHz: f.pitchHz, energy: f.energy, zcr: f.zcr, f0Spread: f.f0Spread, count: 1 });
      return profiles.length;
    }
    // Same speaker (or overflow: merge into the CLOSEST existing label, D2).
    const p = profiles[bestIdx];
    const w = 1 / (p.count + 1);
    p.pitchHz =
      p.pitchHz !== null && f.pitchHz !== null
        ? p.pitchHz * (1 - w) + f.pitchHz * w
        : (f.pitchHz ?? p.pitchHz);
    p.energy = p.energy * (1 - w) + f.energy * w;
    p.zcr = p.zcr * (1 - w) + f.zcr * w;
    p.f0Spread = p.f0Spread * (1 - w) + f.f0Spread * w;
    p.count += 1;
    return bestIdx + 1;
  }

  return {
    observe(samples: Float32Array, timestampMs: number): void {
      if (samples.length === 0) return;
      // Accumulate across chunks of any size; a frame is extracted only from
      // a full FRAME_SAMPLES window. Chunk timestamps are the capture clock
      // (AudioContext.currentTime, comparable with performance.now()).
      const pending = concat(buffer, samples);
      let consumedSamples = 0;
      const totalSamples = buffer.length + samples.length;
      while (pending.length - consumedSamples >= FRAME_SAMPLES) {
        pushFrame(pending.subarray(consumedSamples, consumedSamples + FRAME_SAMPLES), nextFrameMs);
        consumedSamples += FRAME_SAMPLES;
        nextFrameMs += frameMs;
      }
      buffer = pending.slice(consumedSamples);
      // Advance the timeline over the chunk's wall-clock duration so frame
      // timestamps track the capture clock even when a chunk arrives with a
      // timestamp jump (e.g. after a pause).
      if (nextFrameMs < timestampMs) {
        nextFrameMs = timestampMs - ((totalSamples - consumedSamples) / sampleRate) * 1000;
      }
    },

    assign(startMs: number, endMs: number): number | null {
      if (frames.length === 0) return null; // no evidence at all: no label (AC-6)
      const inWindow = frames.filter(
        (f) => f.timestampMs >= startMs - frameMs && f.timestampMs <= endMs,
      );
      // Clock-mismatch / sparse-audio fallback: use the most recent evidence
      // so a label is still produced from the shared stream (never a crash).
      const windowFrames =
        inWindow.length > 0 ? inWindow : frames.slice(-Math.min(frames.length, 20));
      const features = aggregate(windowFrames);
      if (!features) return null;
      return matchOrCreate(features);
    },

    reset(): void {
      buffer = new Float32Array(0);
      nextFrameMs = 0;
      frames.length = 0;
      profiles.length = 0;
    },
  };
}

function concat(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
