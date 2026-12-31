// Pack container format (BTPK) used to map multi-file model sets onto the
// single-blob ModelStore pipeline (issue #2 real-engine integration).
import { describe, expect, it } from 'vitest';
import { packFiles, unpackPack, findFile, requireFile, packSpeakerId } from '../src/models/packArchive';

const enc = (s: string) => new TextEncoder().encode(s);

describe('pack container (BTPK v1)', () => {
  it('round-trips named files', () => {
    const data = packFiles([
      { name: 'model.bin', bytes: enc('model-bytes') },
      { name: 'vocab.spm', bytes: enc('vocab-bytes') },
    ]);
    const files = unpackPack(data);
    expect(files.map((f) => f.name)).toEqual(['model.bin', 'vocab.spm']);
    expect(new TextDecoder().decode(files[0].bytes)).toBe('model-bytes');
  });

  it('preserves binary content exactly', () => {
    const bytes = new Uint8Array(256);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i;
    const files = unpackPack(packFiles([{ name: 'm.tzf.gz', bytes }]));
    expect([...files[0].bytes]).toEqual([...bytes]);
  });

  it('rejects a bad magic signature with an actionable error', () => {
    const data = packFiles([{ name: 'a', bytes: enc('x') }]);
    data[0] = 0x00;
    expect(() => unpackPack(data)).toThrow(/signature.*reinstall/i);
  });

  it('rejects truncated containers', () => {
    expect(() => unpackPack(new Uint8Array(4))).toThrow(/truncated/i);
    const data = packFiles([{ name: 'a', bytes: enc('hello world') }]);
    expect(() => unpackPack(data.slice(0, data.length - 5))).toThrow(/truncated/i);
  });

  it('rejects duplicate and empty file names', () => {
    expect(() => packFiles([{ name: 'a', bytes: enc('1') }, { name: 'a', bytes: enc('2') }])).toThrow(/duplicate/i);
    expect(() => packFiles([{ name: '', bytes: enc('x') }])).toThrow(/non-empty/);
  });

  it('finds and requires files', () => {
    const files = unpackPack(packFiles([{ name: 'model.bin', bytes: enc('m') }]));
    expect(findFile(files, 'nope')).toBeUndefined();
    expect(requireFile(files, 'model.bin', 'p1').length).toBe(1);
    expect(() => requireFile(files, 'missing', 'p1')).toThrow(/p1.*missing.*reinstall/);
  });
});

// ---------------------------------------------------------------------------
// Issue #22 (AC-22.7.1): optional per-pack speakerId in the container header
// ---------------------------------------------------------------------------
describe('pack header speakerId metadata (issue #22, AC-22.7.1)', () => {
  it('round-trips a speakerId through packFiles -> packSpeakerId', () => {
    const data = packFiles([{ name: 'voice.onnx', bytes: enc('m') }], { speakerId: 2 });
    expect(packSpeakerId(data)).toBe(2);
    // unpackPack is unaffected: the same files come back.
    expect(unpackPack(data).map((f) => f.name)).toEqual(['voice.onnx']);
  });

  it('packs WITHOUT metadata keep byte-identical headers and resolve to undefined', () => {
    const data = packFiles([{ name: 'voice.onnx', bytes: enc('m') }]);
    expect(packSpeakerId(data)).toBeUndefined();
    // No speakerId key may leak into the header JSON (byte-stable checksums).
    const headerLen = data[5] | (data[6] << 8) | (data[7] << 16) | (data[8] << 24);
    const header = JSON.parse(new TextDecoder().decode(data.slice(9, 9 + headerLen)));
    expect(header).not.toHaveProperty('speakerId');
    expect(Object.keys(header)).toEqual(['files']);
  });

  it('rejects malformed speakerId values (never a garbage pin)', () => {
    const base = packFiles([{ name: 'a', bytes: enc('x') }], { speakerId: 0 });
    const headerLen = base[5] | (base[6] << 8) | (base[7] << 16) | (base[8] << 24);
    const header = JSON.parse(new TextDecoder().decode(base.slice(9, 9 + headerLen)));
    for (const bad of ['2', 1.5, -3, null]) {
      const patched = new TextEncoder().encode(JSON.stringify({ ...header, speakerId: bad }));
      const out = new Uint8Array(9 + patched.length + 1);
      out.set(base.subarray(0, 4));
      out[4] = 1;
      new DataView(out.buffer).setUint32(5, patched.length, true);
      out.set(patched, 9);
      out[9 + patched.length] = 120; // payload byte
      expect(packSpeakerId(out)).toBeUndefined();
    }
  });
});
