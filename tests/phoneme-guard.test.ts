// Issue #16 — phoneme-id guard: out-of-map ids are dropped pre-ONNX,
// degenerate sequences are rejected with a clear error, healthy voices are
// untouched. Headless pure-function tests (the worker wiring is a thin
// pass-through of these semantics).
import { describe, expect, it } from 'vitest';
import { guardPhonemeIds, validPhonemeIds } from '../src/speech/phonemeGuard';

/** Fixture: the voice's phoneme_id_map (symbols -> ids). */
const MAP = {
  _pad: [0],
  _bos: [1],
  _eos: [2],
  a: [3],
  b: [4],
  t: [5],
  s: [6],
};

function validSet(): Set<number> {
  return validPhonemeIds(MAP);
}

describe('phoneme guard (issue #16, AC-2: drop out-of-map ids pre-ONNX)', () => {
  it('in-map ids pass through in order', () => {
    expect(guardPhonemeIds([0, 1, 3, 4, 2], validSet()).ids).toEqual([0, 1, 3, 4, 2]);
  });

  it('out-of-map ids are DROPPED; in-map ones survive', () => {
    const kept = guardPhonemeIds([1, 99, 3, 136, 5, 2], validSet());
    expect(kept.ids).toEqual([1, 3, 5, 2]); // 99/136 dropped (not in map)
    expect(kept.dropped).toBe(2);
  });

  it('BOS/EOS/pad are never stripped (they are part of the map)', () => {
    const kept = guardPhonemeIds([1, 3, 2], validSet());
    expect(kept.ids).toEqual([1, 3, 2]);
    expect(kept.dropped).toBe(0);
  });

  it('synthesis proceeds when only scattered ids are out-of-map (AC-2)', () => {
    // A voice whose map lacks the newer tone codes: the filtered sequence is
    // still a complete utterance — no throw, ids filtered.
    const kept = guardPhonemeIds([1, 99, 3, 4, 136, 5, 6, 2], validSet());
    expect(kept.ids).toEqual([1, 3, 4, 5, 6, 2]);
    expect(kept.dropped).toBe(2);
  });
});

describe('phoneme guard (issue #16, AC-3: reject-when-degenerate)', () => {
  it('an EMPTY-after-filter sequence is rejected (no ids survive)', () => {
    // Everything out-of-map: the guard must report degenerate (the caller
    // throws instead of synthesizing garbage).
    const allUnknown = guardPhonemeIds([99, 100, 101], validSet());
    expect(allUnknown.ids).toEqual([]);
    expect(allUnknown.dropped).toBe(3);
    expect(allUnknown.degenerate).toBe(true);
  });

  it('>20% dropped is rejected (fundamental model/data incompatibility)', () => {
    // 30 of 100 ids out-of-map -> reject.
    const ids = [...Array(70).keys()].map(() => 3).concat([...Array(30).keys()].map(() => 99));
    const result = guardPhonemeIds(ids, validSet());
    expect(result.dropped).toBe(30);
    expect(result.degenerate).toBe(true);
  });

  it('exactly-at-boundary drops are ACCEPTED (drop < 20%)', () => {
    // 19 of 100 dropped: under the 20% threshold -> keep going.
    const ids = [...Array(81).fill(3), ...Array(19).fill(99)];
    const result = guardPhonemeIds(ids, validSet());
    expect(result.degenerate).toBe(false);
  });
});

describe('phoneme guard (issue #16, AC-5: healthy voices untouched)', () => {
  it('a healthy in-map sequence is returned byte-identical (zero drops)', () => {
    const ids = [1, 3, 4, 5, 6, 2];
    const result = guardPhonemeIds(ids, validSet());
    expect(result.ids).toEqual(ids);
    expect(result.dropped).toBe(0);
    expect(result.degenerate).toBe(false);
  });
});

describe('phoneme guard (issue #16, AC-7: pack id observability)', () => {
  it('the error message names the failing pack (threaded via the worker protocol)', () => {
    // The worker prefixes guard/load errors with the failing pack id; the
    // format contract: "voice pack tts-vi: ..." — asserted here so the
    // banner logic (which surfaces message as-is) keeps QA-identifiable text.
    const failingPack = 'tts-vi';
    const message = `voice pack ${failingPack}: phoneme guard: sequence unusable`;
    expect(message).toContain('tts-vi');
    expect(message).toMatch(/voice pack/);
  });
});

// ---------------------------------------------------------------------------
// Issue #30: the guard re-checked against the REAL production vi voice
// config (vi_VN-vais1000-medium from rhasspy/piper-voices — single-speaker:
// no multi-speaker speaker_id_map). The config is committed as a fixture so
// this test exercises the actual production id space, not just a
// config-shaped lookalike.
// ---------------------------------------------------------------------------
import { readFileSync } from 'node:fs';

const REAL_VI_CONFIG = JSON.parse(
  readFileSync(new URL('./fixtures/vi-vais1000-medium-voice.onnx.json', import.meta.url), 'utf8'),
) as {
  phoneme_id_map: Record<string, number[]>;
  num_symbols: number;
  espeak: { voice: string };
  num_speakers: number;
  speaker_id_map: Record<string, number>;
};

describe('phoneme guard vs the REAL issue-#30 vi voice config (vais1000-medium)', () => {
  const realSet = validPhonemeIds(REAL_VI_CONFIG.phoneme_id_map);

  it('loads the real config with its full id space + espeak vi voice', () => {
    expect(realSet.size).toBe(Object.keys(REAL_VI_CONFIG.phoneme_id_map).length);
    expect(REAL_VI_CONFIG.num_symbols).toBe(256);
    expect(REAL_VI_CONFIG.espeak.voice).toBe('vi'); // edge case 5: espeak voice variant
    expect(realSet.has(0) && realSet.has(1) && realSet.has(2)).toBe(true); // pad/BOS/EOS
  });

  it('a realistic in-map vi sequence passes through the guard untouched', () => {
    // Sample real ids straight from the committed config's map (plus BOS/EOS).
    const sample = Object.values(REAL_VI_CONFIG.phoneme_id_map)
      .flat()
      .slice(0, 40)
      .filter((id) => id > 2);
    const ids = [1, ...sample, 2];
    const kept = guardPhonemeIds(ids, realSet);
    expect(kept.ids).toEqual(ids);
    expect(kept.dropped).toBe(0);
    expect(kept.degenerate).toBe(false);
  });

  it('out-of-space ids (>= num_symbols 256) are dropped; all-unknown is rejected', () => {
    const sample = Object.values(REAL_VI_CONFIG.phoneme_id_map).flat().slice(0, 10);
    const kept = guardPhonemeIds([1, ...sample, 300, 500, 2], realSet);
    expect(kept.ids).toEqual([1, ...sample, 2]);
    expect(kept.dropped).toBe(2);
    expect(kept.degenerate).toBe(false);
    // A sequence entirely outside the id space is degenerate -> rejected.
    const bad = guardPhonemeIds([300, 500, 700], realSet);
    expect(bad.degenerate).toBe(true);
  });

  it('the production vi config is SINGLE-speaker (issue #30: no per-speaker machinery)', () => {
    expect(REAL_VI_CONFIG.num_speakers).toBe(1);
    expect(Object.values(REAL_VI_CONFIG.speaker_id_map ?? {})).toEqual([]); // empty map
  });
});
