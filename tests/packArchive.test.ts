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
