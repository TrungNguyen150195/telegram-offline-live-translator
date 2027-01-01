/**
 * Issue #49 rework round 1 — device-QA fix 1: the Apple Translation bridge
 * (NativeMtEngine) must satisfy the stripContextTranslation single-line
 * contract even when the framework returns multi-line output (sentence
 * splitting), and its bridge must be injectable for headless tests
 * (setNativeBridgeForTests, same pattern as setLlamaCppBridgeForTests).
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { NativeMtEngine, setNativeBridgeForTests } from '../src/mt/native/nativeEngine';
import { stripContextTranslation } from '../src/mt/context';
import { nativeBridgeSupported } from '../src/mt/native/nativeEngine';

interface FakeBridgeOpts {
  supported?: boolean;
  output: string | Error | ((req: { text: string; from: string; to: string }) => string);
  received?: Array<{ text: string; from: string; to: string }>;
}

function fakeBridge(opts: FakeBridgeOpts) {
  return {
    async isSupported(): Promise<{ supported: boolean }> {
      return { supported: opts.supported ?? true };
    },
    async translate(req: { text: string; from: string; to: string }): Promise<{ text: string }> {
      opts.received?.push(req);
      if (opts.output instanceof Error) throw opts.output;
      return { text: typeof opts.output === 'function' ? opts.output(req) : opts.output };
    },
  };
}

beforeEach(() => {
  setNativeBridgeForTests(undefined); // back to the (lazily registered) real bridge
});

describe('NativeMtEngine — multiline bridge output (device-QA fix 1)', () => {
  it('collapses multi-line bridge output to ONE line; context echo preserved', async () => {
    // Apple splits "Guten Abend, wie geht es dir?" into multiple lines.
    const bridge = fakeBridge({ output: 'Chào buổi tối.\nBạn khỏe không?\nRất vui được gặp bạn.' });
    setNativeBridgeForTests(bridge);
    const engine = new NativeMtEngine();
    const out = await engine.translate('Erster Kontextsatz.\nZweiter Kontextsatz.\nGuten Abend, wie geht es dir?', 'de', 'vi');
    expect(out.split('\n')).toEqual([
      'Erster Kontextsatz.',
      'Zweiter Kontextsatz.',
      'Chào buổi tối. Bạn khỏe không? Rất vui được gặp bạn.',
    ]);
  });

  it('round-trips through stripContextTranslation (2 context + 1 = 3 sentences)', async () => {
    // The bridge translated 'Der Satz.' but split it across two lines.
    const bridge = fakeBridge({
      output: (req) =>
        req.text === 'Der Satz.' ? 'Dòng hai.\n(Part two of the sentence.)' : 'context translation',
    });
    setNativeBridgeForTests(bridge);
    const engine = new NativeMtEngine();
    const out = await engine.translate('Kontext A.\nKontext B.\nDer Satz.', 'de', 'vi');
    // exactly what the pipeline does (AC-CX-2): the collapsed single-line
    // output round-trips (pre-#49 this threw "expected 3 sentence(s), got 5")
    expect(out.split('\n')).toHaveLength(3);
    expect(stripContextTranslation(out, 2)).toBe('Dòng hai. (Part two of the sentence.)');
  });

  it('collapses trailing/leading/multiple whitespace runs (tabs, blank lines)', async () => {
    const bridge = fakeBridge({ output: '\n  Xin   chào \t\n\n  thế giới  \n' });
    setNativeBridgeForTests(bridge);
    const engine = new NativeMtEngine();
    expect(await engine.translate('Hallo.', 'de', 'vi')).toBe('Xin chào thế giới');
  });

  it('single-line bridge output is unchanged (byte-identical contract)', async () => {
    const bridge = fakeBridge({ output: '  Guten Morgen  ' });
    setNativeBridgeForTests(bridge);
    const engine = new NativeMtEngine();
    expect(await engine.translate('Guten Morgen.', 'de', 'vi')).toBe('Guten Morgen');
  });

  it('empty sentence translation stays empty (no crash)', async () => {
    const bridge = fakeBridge({ output: '' });
    setNativeBridgeForTests(bridge);
    const engine = new NativeMtEngine();
    expect(await engine.translate('', 'de', 'vi')).toBe('');
  });

  it('translate only sends the FINAL sentence to the bridge (context stays in the echo)', async () => {
    const received: Array<{ text: string; from: string; to: string }> = [];
    const bridge = fakeBridge({ output: 'xin chào', received });
    setNativeBridgeForTests(bridge);
    const engine = new NativeMtEngine();
    await engine.translate('A.\nB.', 'de', 'vi');
    expect(received).toEqual([{ text: 'B.', from: 'de', to: 'vi' }]);
  });

  it('translate throws when there is no bridge (FallbackMtEngine handles it)', async () => {
    setNativeBridgeForTests(null);
    const engine = new NativeMtEngine();
    await expect(engine.translate('Hallo.', 'de', 'vi')).rejects.toThrow(/bridge unavailable/);
  });

  it('loadPair throws when the bridge is unsupported (demoted tier engages)', async () => {
    setNativeBridgeForTests(fakeBridge({ output: 'x', supported: false }));
    const engine = new NativeMtEngine();
    await expect(engine.loadPair('de->vi')).rejects.toThrow(/unsupported/);
  });

  it('probe reflects the bridge: false without one, true with a supported one', async () => {
    setNativeBridgeForTests(null);
    expect(await nativeBridgeSupported()).toBe(false);
    setNativeBridgeForTests(fakeBridge({ output: 'x', supported: true }));
    expect(await nativeBridgeSupported()).toBe(true);
  });
});
