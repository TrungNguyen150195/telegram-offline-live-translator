/**
 * Client feature detection (AC-13).
 *
 * The app refuses to enter any recording state unless all required features
 * exist: WebAssembly + SIMD, AudioWorklet, Web Workers, getUserMedia, and a
 * new-enough Telegram Web App client. Detection is injectable so tests run
 * headless in Node without a browser.
 */

/** WebAssembly.validate bytes that only decode on a SIMD-capable engine. */
export const WASM_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15,
  253, 98, 11,
]);

/** Minimum Telegram Web App version with stable getUserMedia + events (spike, docs/ios-spike.md). */
export const MIN_TELEGRAM_VERSION = '7.0';

export interface FeatureEnv {
  hasWebAssembly: boolean;
  hasSimd: boolean;
  hasAudioWorklet: boolean;
  hasWorker: boolean;
  hasGetUserMedia: boolean;
  isSecureContext: boolean;
  telegramVersion: string | null;
}

export interface FeatureReport {
  supported: boolean;
  missing: string[];
}

export interface DetectOptions {
  /**
   * Outside Telegram the SDK script hardcodes WebApp.version = '6.0', so the
   * version gate alone must not report every plain browser as unsupported
   * (demo mode, amended AC-2). When set, ONLY the Telegram client version
   * gate is skipped; every other capability check still applies. Real
   * Telegram clients always carry initData, so the full AC-13 check
   * (including the version gate) applies there.
   */
  skipTelegramVersionGate?: boolean;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function detectFeatures(env: FeatureEnv, options: DetectOptions = {}): FeatureReport {
  const missing: string[] = [];
  if (!env.hasWebAssembly) missing.push('WebAssembly');
  if (!env.hasSimd) missing.push('WebAssembly SIMD');
  if (!env.hasAudioWorklet) missing.push('AudioWorklet');
  if (!env.hasWorker) missing.push('Web Workers');
  if (!env.hasGetUserMedia) missing.push('getUserMedia (microphone)');
  if (!env.isSecureContext) missing.push('secure context (HTTPS)');
  if (
    !options.skipTelegramVersionGate &&
    (env.telegramVersion === null ||
      compareVersions(env.telegramVersion, MIN_TELEGRAM_VERSION) < 0)
  ) {
    missing.push(`Telegram client >= ${MIN_TELEGRAM_VERSION} (current: ${env.telegramVersion ?? 'unknown'})`);
  }
  return { supported: missing.length === 0, missing };
}

/** Read the real browser/WebView environment. Kept separate for testability. */
export function probeEnvironment(): FeatureEnv {
  let hasSimd = false;
  try {
    hasSimd = typeof WebAssembly !== 'undefined' && WebAssembly.validate(WASM_SIMD_PROBE);
  } catch {
    hasSimd = false;
  }
  return {
    hasWebAssembly: typeof WebAssembly !== 'undefined',
    hasSimd,
    hasAudioWorklet: typeof AudioWorkletNode !== 'undefined',
    hasWorker: typeof Worker !== 'undefined',
    hasGetUserMedia:
      typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia,
    isSecureContext: typeof window !== 'undefined' ? window.isSecureContext === true : false,
    telegramVersion:
      typeof window !== 'undefined' &&
      typeof (window as { Telegram?: { WebApp?: { version?: string } } }).Telegram?.WebApp
        ?.version === 'string'
        ? ((window as unknown as { Telegram: { WebApp: { version: string } } }).Telegram.WebApp.version as string)
        : null,
  };
}
