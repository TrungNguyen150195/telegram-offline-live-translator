// Pack container format (BTPK) used to map multi-file model sets onto the
// single-blob ModelStore pipeline (issue #2 real-engine integration).
import { describe, expect, it } from 'vitest';
import { packFiles, unpackPack, findFile, requireFile } from '../src/models/packArchive';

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
// Issue #30: the per-pack speakerId header metadata (issue #22) is REMOVED.
// The parser keeps accepting pre-#30 headers that carry the key (backward
// compatibility: old installed caches must still unpack byte-identically).
// ---------------------------------------------------------------------------
describe('pack header backward compatibility (issue #30)', () => {
  function rebuildWithSpeakerId(data: Uint8Array, speakerId: number): Uint8Array {
    const headerLen = data[5] | (data[6] << 8) | (data[7] << 16) | (data[8] << 24);
    const header = JSON.parse(new TextDecoder().decode(data.slice(9, 9 + headerLen)));
    const patched = new TextEncoder().encode(JSON.stringify({ ...header, speakerId }));
    const out = new Uint8Array(9 + patched.length + data.length - 9 - headerLen);
    out.set(data.subarray(0, 9));
    new DataView(out.buffer).setUint32(5, patched.length, true);
    out.set(patched, 9);
    out.set(data.subarray(9 + headerLen), 9 + patched.length);
    return out;
  }

  it('a pre-#30 header carrying speakerId still unpacks (field ignored, never rejected)', () => {
    const data = rebuildWithSpeakerId(packFiles([{ name: 'voice.onnx', bytes: enc('m') }]), 2);
    // unpackPack only reads `files` — the legacy key is ignored.
    const files = unpackPack(data);
    expect(files.map((f) => f.name)).toEqual(['voice.onnx']);
    expect(new TextDecoder().decode(files[0].bytes)).toBe('m');
  });

  it('packs built by the current writer carry NO speakerId key (byte-stable headers)', () => {
    const data = packFiles([{ name: 'voice.onnx', bytes: enc('m') }]);
    const headerLen = data[5] | (data[6] << 8) | (data[7] << 16) | (data[8] << 24);
    const header = JSON.parse(new TextDecoder().decode(data.slice(9, 9 + headerLen)));
    expect(Object.keys(header)).toEqual(['files']);
  });
});
