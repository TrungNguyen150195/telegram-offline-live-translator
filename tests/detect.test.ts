/** AC-13: feature detection gates unsupported clients before any recording state. */
import { describe, expect, it } from 'vitest';
import { detectFeatures, MIN_TELEGRAM_VERSION, type FeatureEnv } from '../src/features/detect';

const GOOD: FeatureEnv = {
  hasWebAssembly: true,
  hasSimd: true,
  hasAudioWorklet: true,
  hasWorker: true,
  hasGetUserMedia: true,
  isSecureContext: true,
  telegramVersion: '9.0',
};

describe('detectFeatures', () => {
  it('accepts a fully capable client', () => {
    expect(detectFeatures(GOOD)).toEqual({ supported: true, missing: [] });
  });

  it('lists every missing feature (AC-13)', () => {
    const report = detectFeatures({
      ...GOOD,
      hasSimd: false,
      hasAudioWorklet: false,
      hasGetUserMedia: false,
      isSecureContext: false,
    });
    expect(report.supported).toBe(false);
    expect(report.missing).toEqual([
      'WebAssembly SIMD',
      'AudioWorklet',
      'getUserMedia (microphone)',
      'secure context (HTTPS)',
    ]);
  });

  it('rejects old Telegram clients with the minimum version listed (AC-13)', () => {
    const report = detectFeatures({ ...GOOD, telegramVersion: '6.3' });
    expect(report.supported).toBe(false);
    expect(report.missing[0]).toContain(MIN_TELEGRAM_VERSION);
    expect(report.missing[0]).toContain('6.3');
  });

  it('rejects unknown Telegram client versions (AC-13)', () => {
    const report = detectFeatures({ ...GOOD, telegramVersion: null });
    expect(report.supported).toBe(false);
    expect(report.missing.some((m) => m.includes('Telegram client'))).toBe(true);
  });

  it('no partial recording state can start when unsupported (AC-13)', () => {
    // Consumer contract: the App only reaches 'ready' when supported; this
    // asserts the gate predicate directly.
    const report = detectFeatures({ ...GOOD, hasWebAssembly: false });
    expect(report.supported).toBe(false);
    expect(report.missing).toContain('WebAssembly');
  });

  // Loop 3 (amended AC-2): outside Telegram the SDK hardcodes version '6.0';
  // demo mode must skip ONLY the version gate.
  it('demo mode: skipTelegramVersionGate accepts the SDK-hardcoded 6.0 version', () => {
    const report = detectFeatures({ ...GOOD, telegramVersion: '6.0' }, {
      skipTelegramVersionGate: true,
    });
    expect(report).toEqual({ supported: true, missing: [] });
  });

  it('demo mode: every non-version check still applies when the gate is skipped', () => {
    const report = detectFeatures(
      { ...GOOD, telegramVersion: '6.0', hasSimd: false, hasAudioWorklet: false },
      { skipTelegramVersionGate: true },
    );
    expect(report.supported).toBe(false);
    expect(report.missing).toEqual(['WebAssembly SIMD', 'AudioWorklet']);
  });

  it('AC-13 intact: the version gate applies by default (real Telegram clients)', () => {
    expect(detectFeatures({ ...GOOD, telegramVersion: '6.0' }).supported).toBe(false);
    expect(
      detectFeatures({ ...GOOD, telegramVersion: '6.0' }, {}).supported,
    ).toBe(false);
  });
});
