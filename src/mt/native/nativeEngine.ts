/**
 * Issue #44 device QA — native on-device translation engine (Option A).
 *
 * Uses the system Translation framework via the TranslationBridge Capacitor
 * plugin (iOS 26+): Apple's on-device translation, zero download, no
 * in-WebView model memory. The interface matches MtEngine so the pipeline,
 * selection chain and indicators work unchanged. Unsupported sessions fall
 * back to the Bergamot path (the caller decides via isSupported()).
 */
import { registerPlugin } from '@capacitor/core';
import type { Lang } from '../../shared/types';
import type { TranslationResult } from '../translator';
import { diagLog } from '../../shared/diag';
import { toSentenceLine } from '../context';

interface TranslationBridgePlugin {
  isSupported(): Promise<{ supported: boolean }>;
  translate(opts: { text: string; from: string; to: string }): Promise<{ text: string }>;
}

let cachedBridge: TranslationBridgePlugin | null | undefined;

function getBridge(): TranslationBridgePlugin | null {
  if (cachedBridge !== undefined) return cachedBridge;
  try {
    cachedBridge = registerPlugin<TranslationBridgePlugin>('TranslationBridge');
    return cachedBridge;
  } catch {
    return null;
  }
}

/**
 * Tests only: injects a bridge fake (or null = "no native shell") /
 * undefined resets to the real bridge — same pattern as
 * setLlamaCppBridgeForTests (issue #49 rework round 1, device-QA fix 1).
 */
export function setNativeBridgeForTests(bridge: TranslationBridgePlugin | null | undefined): void {
  cachedBridge = bridge;
}

export class NativeMtEngine {
  /** No resources to release — the bridge is process-wide (AC-8 contract). */
  dispose(): void {
    /* nothing resident */
  }

  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    diagLog('native: translate…');
    const bridge = getBridge();
    if (!bridge) throw new Error('native translation bridge unavailable');
    // Context contract (AC-CX-1/AC-LLM-3): the pipeline prepends the context
    // sentences to the input; translate ONLY the final sentence and echo the
    // context lines verbatim so stripContextTranslation extracts the fresh
    // translation.
    const lines = text.split('\n');
    const sentence = lines[lines.length - 1];
    const context = lines.slice(0, -1);
    const res = await bridge.translate({ text: sentence, from, to });
    // Device-QA fix 1 (issue #49): Apple's Translation framework can return
    // MULTI-LINE output (sentence splitting). The stripContextTranslation
    // contract needs exactly ONE line per engine hop — collapse ALL whitespace
    // runs to single spaces + trim (same line-contract as sanitizeLlmOutput).
    // The echoed context lines are input lines (already single-line) and are
    // never touched.
    const translated = toSentenceLine(res.text);
    return context.length > 0 ? [...context, translated].join('\n') : translated;
  }

  /**
   * Direct single-pass path (issue #65 device QA): the system bridge serves
   * ANY pair (incl. de<->vi) directly. Without this override the pipeline's
   * generic pivot orchestration wrongly routed de<->vi through TWO English
   * pivot hops (de->en, en->vi) on the native engine — doubling latency and
   * mis-framing the passes (same pattern as LlmMtEngine, #44 AC-LLM-1).
   */
  async translateWithTimings(text: string, from: Lang, to: Lang): Promise<TranslationResult> {
    const startedAt = performance.now();
    const translated = await this.translate(text, from, to);
    return { text: translated, passes: [{ from, to, ms: performance.now() - startedAt }] };
  }

  /** The system engine needs no preload — availability check only. */
  async loadPair(_pair: unknown): Promise<void> {
    const bridge = getBridge();
    if (!bridge) throw new Error('native translation bridge unavailable');
    const res = await bridge.isSupported();
    if (!res.supported) {
      throw new Error('native translation bridge unsupported on this device');
    }
  }
}

/** True when the device can serve system on-device translation (iOS 26+). */
export async function nativeBridgeSupported(): Promise<boolean> {
  try {
    const bridge = getBridge();
    if (!bridge) return false;
    const r = await bridge.isSupported();
    return r.supported;
  } catch (err) {
    void (globalThis as { __nativeProbeError?: unknown }).__nativeProbeError;
    diagLog(`native probe FAILED: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
