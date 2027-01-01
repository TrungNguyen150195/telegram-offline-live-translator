/**
 * Issue #49 — native llama.cpp runtime (iOS Capacitor plugin "LlamaCpp").
 *
 * llama.cpp is embedded in the app binary (Swift) and serves the SAME
 * LlmRuntime contract as the wllama WASM runtimes (AC-NLM-1): the weights
 * live as a native sandbox file and are MMAP'd by the OS, inference runs on
 * a native background queue OUTSIDE the WKWebView process (AC-NLM-3) and the
 * ~1-1.5 GB WebView JS-heap ceiling disappears (AC-NLM-15, device-verified).
 *
 * Bridge discipline (AC-NLM-2): the JS layer hands over ONLY a pack id +
 * SHA-256 reference — NEVER the GGUF bytes. The single exception is the
 * ONE-TIME persist handoff (AC-NLM-4, chunked base64 per OQ-3), which writes
 * the verified download to the native sandbox; every later load mmaps from
 * disk with zero bytes over the bridge (AC-NLM-6).
 *
 * The plugin is registered lazily (same pattern as NativeMtEngine's
 * TranslationBridge) so plain-browser sessions never touch Capacitor.
 */
import { registerPlugin } from '@capacitor/core';
import { AppError, ErrorCode } from '../../shared/errors';
import { diagLog } from '../../shared/diag';
import { resolveLlmMtPackId } from '../../models/packIds';
import type { LlmGenerateRequest, LlmModelHandle, LlmRuntime } from './runtime';
import type { NativeModelPersistor } from '../../models/nativePersist';

/** Shape of the native "LlamaCpp" plugin surface (ios/App/App/LlamaCppPlugin.swift). */
export interface LlamaCppPluginShape {
  isSupported(): Promise<{ supported: boolean; core?: string }>;
  persistBegin(opts: { packId: string; sha256: string; totalBytes: number }): Promise<{ begun: boolean; tmpPath?: string }>;
  persistChunk(opts: { packId: string; index: number; base64: string }): Promise<{ written: number }>;
  persistCommit(opts: { packId: string; sha256: string }): Promise<{ persisted: boolean; path?: string; bytes?: number; sha256?: string }>;
  nativeModelStatus(opts: { packId: string; sha256?: string }): Promise<{ persisted: boolean; path?: string; bytes?: number; sha256Matches?: boolean }>;
  deleteModel(opts: { packId: string }): Promise<{ deleted: boolean }>;
  loadModel(opts: { packId: string; sha256: string; nCtx: number }): Promise<{ loaded: boolean; path?: string; bytes?: number }>;
  generate(opts: { system: string; user: string; maxTokens: number; temperature: number }): Promise<{ text: string }>;
  abort(): Promise<{ aborted: boolean }>;
  dispose(): Promise<{ released: boolean }>;
}

let cachedBridge: LlamaCppPluginShape | null | undefined;

/** Lazily resolves the Capacitor bridge; null on plain web (no native shell). */
export function getLlamaCppBridge(): LlamaCppPluginShape | null {
  if (cachedBridge !== undefined) return cachedBridge;
  try {
    cachedBridge = registerPlugin<LlamaCppPluginShape>('LlamaCpp');
    return cachedBridge;
  } catch {
    cachedBridge = null;
    return null;
  }
}

let probeMemo: boolean | undefined;

/**
 * Probe: is the native llama.cpp plugin present and functional? Memoized for
 * the whole session — a failed probe is NEVER retried (edge case: a plain
 * browser/dev server must not hammer an unimplemented bridge method).
 */
export async function nativeLlamaSupported(): Promise<boolean> {
  if (probeMemo !== undefined) return probeMemo;
  try {
    const bridge = getLlamaCppBridge();
    probeMemo = bridge ? (await bridge.isSupported()).supported === true : false;
  } catch (err) {
    diagLog(`llm-native probe FAILED: ${err instanceof Error ? err.message : String(err)}`);
    probeMemo = false;
  }
  return probeMemo;
}

/** Tests only: clears the session memoization of nativeLlamaSupported(). */
export function resetNativeLlamaProbeForTests(): void {
  probeMemo = undefined;
}

/** Tests only: injects a bridge fake (or null = "no native shell") / undefined resets to the real bridge. */
export function setLlamaCppBridgeForTests(bridge: LlamaCppPluginShape | null | undefined): void {
  cachedBridge = bridge;
}

/** Context window — same budget as the wllama runtimes (KV-cache footprint). */
const NATIVE_LLM_N_CTX = 512;

export interface NativeLlamaRuntimeOptions {
  /** Pack id of the GGUF to mmap (default: the #44 LLM pack). */
  packId?: string;
  /**
   * Expected SHA-256 of the GGUF (from the pack meta). Required for the
   * byte-payload recovery path (persist + load); the handle path carries its
   * own sha256.
   */
  expectedSha256?: string;
  /** Injectable plugin (tests). Defaults to the real Capacitor bridge. */
  plugin?: LlamaCppPluginShape | null;
  /** Injectable persistor (tests). Defaults to a shared chunked persistor. */
  persistor?: NativeModelPersistor;
  /** Context window override (tests). */
  nCtx?: number;
}

/** Is the load argument a LlmModelHandle (path reference) rather than bytes? */
function isModelHandle(model: unknown): model is LlmModelHandle {
  return typeof model === 'object' && model !== null && typeof (model as LlmModelHandle).packId === 'string';
}

/**
 * Creates the native llama.cpp runtime behind the EXISTING LlmRuntime
 * interface (AC-NLM-1) — LlmMtEngine, FallbackMtEngine and the whole engine
 * chain work unchanged with it.
 */
export async function createNativeLlamaRuntime(opts: NativeLlamaRuntimeOptions = {}): Promise<LlmRuntime> {
  const { NativeModelPersistor } = await import('../../models/nativePersist');
  const packId = opts.packId ?? resolveLlmMtPackId();
  const plugin = opts.plugin !== undefined ? opts.plugin : getLlamaCppBridge();
  const persistor = opts.persistor ?? new NativeModelPersistor(plugin);
  const nCtx = opts.nCtx ?? NATIVE_LLM_N_CTX;
  let loaded = false;
  let disposed = false;

  const loadFromDisk = async (sha256: string): Promise<void> => {
    // The plugin verifies the sandbox file against sha256 (full-file hash)
    // BEFORE the mmap — a corrupt native file is never loaded (AC-NLM-5).
    const res = await plugin!.loadModel({ packId, sha256, nCtx });
    if (!res.loaded) throw new AppError(ErrorCode.ModelNotInstalled, `Native model '${packId}' failed to load`, true);
    loaded = true;
  };

  return {
    kind: 'native',

    async load(model: Uint8Array | Blob | LlmModelHandle): Promise<void> {
      if (disposed) throw new Error('native LLM runtime already disposed');
      if (!plugin) throw new Error('native llama.cpp plugin unavailable');
      if (isModelHandle(model)) {
        // AC-NLM-2: only a pack-id + checksum reference crosses the bridge.
        const status = await plugin.nativeModelStatus({ packId: model.packId, sha256: model.sha256 });
        if (!status.persisted || status.sha256Matches === false) {
          throw new AppError(
            ErrorCode.ChecksumMismatch,
            `Native model '${model.packId}' is missing or corrupt on disk`,
            true,
          );
        }
        await loadFromDisk(model.sha256);
        return;
      }
      // Byte payload: the ONE-TIME persist handoff (AC-NLM-4/OQ-3). The
      // verified bytes are chunked to the plugin, written atomically (temp +
      // rename), and only the mmap'd DISK copy is ever used afterwards.
      if (!opts.expectedSha256) {
        throw new AppError(
          ErrorCode.ModelNotInstalled,
          `Native model '${packId}' is not persisted and no expected checksum is available`,
          true,
        );
      }
      await persistor.persistModel({ packId, sha256: opts.expectedSha256, source: model });
      await loadFromDisk(opts.expectedSha256);
    },

    async generate(request: LlmGenerateRequest): Promise<string> {
      if (disposed) throw new Error('native LLM runtime disposed — generation dropped (AC-NLM-7)');
      if (!loaded) throw new Error('LLM runtime not loaded — call load() first');
      const genStart = Date.now();
      try {
        // Inference runs on the native background queue (AC-NLM-3); this
        // await crosses the bridge and never blocks the WKWebView main thread.
        const res = await plugin!.generate({
          system: request.system,
          user: request.user,
          maxTokens: request.maxTokens ?? 128,
          temperature: request.temperature ?? 0.1,
        });
        // Abandoned generation (dispose): never surface a result that left
        // the engine after it was dropped (AC-NLM-7). Overlapping LIVE
        // generations are legitimate (provisional + final segment overlap):
        // the plugin serializes them on its inference queue and each runs
        // statelessly (full context in the prompt), so a late result is
        // still valid — only disposal invalidates it. (Device-QA failure
        // #2 cascade fix: the previous seq-based supersede check turned a
        // benign overlap into a permanent Bergamot fallback.)
        if (disposed) {
          throw new Error('native generation dropped (disposed)');
        }
        // Device latency telemetry (issue #49): per-generation duration +
        // output size, so the device numbers can drive speed tuning later
        // (Metal is default-active in this llama build — no flags needed).
        diagLog(`llm: translate ${Date.now() - genStart}ms (${res.text.length} chars)`);
        return res.text;
      } catch (err) {
        if (disposed) throw new Error('native LLM runtime disposed — generation dropped (AC-NLM-7)');
        throw err;
      }
    },

    dispose(): void {
      disposed = true;
      loaded = false;
      if (!plugin) return;
      // Free the inference task early, then release the native session and
      // the mmap'd weights. dispose() must never throw and never reject.
      void plugin
        .abort()
        .then(() => plugin.dispose())
        .then(() => diagLog('llm-native: runtime released'))
        .catch(() => {
          /* already released — dispose must never throw */
        });
    },
  };
}
