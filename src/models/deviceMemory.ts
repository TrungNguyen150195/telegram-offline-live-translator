/**
 * Issue #57 — the deviceMemory selection seam (AC-57-3a).
 *
 * This seam did NOT exist before #57 (OQ-1 code inspection: zero hits for
 * `deviceMemory|lowRam` over src/ + tests/). It is the single physical-RAM
 * query used by the LLM pack selection (packIds.resolveLlmMtPackId):
 *
 *   - >= 6 GB physical RAM -> default `llm-qwen3-4b-q4` (AC-57-3b)
 *   - <  6 GB physical RAM -> default `llm-qwen3-1.7b-q4` (AC-57-3c)
 *   - unknown / unavailable -> conservative 1.7B default (low-RAM-safe)
 *
 * The engine-level LLM->Bergamot fallback (llmFallback.ts) is UNCHANGED and
 * orthogonal: the seam gates the MODEL within the LLM path, never the path
 * itself (AC-57-3d — the `llm-mt.v1` / VITE_LLM_MT flag keeps gating the path).
 *
 * Default source: `navigator.deviceMemory` (Chromium/Android, GiB, coarse —
 * the API reports approximate RAM rounded down). iOS Safari/WKWebView does
 * NOT expose it today -> the seam returns null and selection stays on the
 * conservative 1.7B default; the device-QA round (AC-57-5) records the real
 * device numbers and may extend this seam with a native bridge query.
 *
 * Tests inject a source with setDeviceMemorySource() (headless, no navigator
 * dependency); always reset it afterwards to keep suites order-independent.
 */

/** Injectable physical-RAM source: returns GiB, or null when unknown. */
export type DeviceMemorySource = () => number | null;

let injectedSource: DeviceMemorySource | null = null;

/**
 * Replace the physical-RAM source (tests / a future native bridge probe).
 * Pass null to restore the default `navigator.deviceMemory` query.
 */
export function setDeviceMemorySource(source: DeviceMemorySource | null): void {
  injectedSource = source;
}

/** Physical RAM in GiB, or null when the platform does not expose it. */
export function getDeviceMemoryGb(): number | null {
  try {
    if (injectedSource) return injectedSource();
    const nav = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { deviceMemory?: number });
    const gb = nav?.deviceMemory;
    return typeof gb === 'number' && Number.isFinite(gb) && gb > 0 ? gb : null;
  } catch {
    return null; // never let a RAM query break selection
  }
}
