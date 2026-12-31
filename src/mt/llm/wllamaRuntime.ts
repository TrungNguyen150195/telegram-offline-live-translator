/**
 * Issue #44 — production LLM runtime: Wllama (@wllama/wllama, pinned 4.1.0),
 * llama.cpp compiled to WASM. ONE runtime serves BOTH flavors of the #44
 * fallback chain from the SAME Qwen3 GGUF pack:
 *   - gpuLayers > 0  -> llama.cpp WebGPU backend (primary, "LLM · WebGPU")
 *   - gpuLayers == 0 -> pure WASM CPU (fallback, "LLM · CPU")
 *
 * The module is imported DYNAMICALLY so the wllama chunk (and its worker
 * code) is only fetched when an LLM pack is actually present — the Bergamot
 * bundle is untouched. Inference runs in wllama's own dedicated worker(s).
 *
 * Same-origin assets (public/llm/wasm/, populated by `npm run fetch:models`):
 * the standard build and the Safari compat build (WKWebView has no JSPI/
 * relaxed SIMD — wllama picks the compat WASM automatically when needed, so
 * no CDN is contacted at runtime = fully offline, AC-LLM-10).
 */
import { assetUrl } from '../../shared/assetUrl';
import { diagLog } from '../../shared/diag';
import type { LlmGenerateRequest, LlmRuntime } from './runtime';

export interface LlmRuntimeAssets {
  /** Standard wllama WASM (single-/multi-thread build). */
  wasmUrl: string;
  /** Safari-compat wllama WASM (same-origin; replaces the CDN default). */
  compatWasmUrl: string;
}

export function defaultLlmRuntimeAssets(): LlmRuntimeAssets {
  return {
    wasmUrl: assetUrl('llm/wasm/wllama.wasm'),
    compatWasmUrl: assetUrl('llm/wasm/wllama-compat.wasm'),
  };
}

/** Context window: system + 2 context sentences + sentence fits easily.
 *  Issue #46 device QA: reduced 2048 -> 512 to shrink the KV cache footprint;
 *  the prompt (system + 2 context sentences + one sentence, <=128 tokens out)
 *  fits comfortably in 512. */
const LLM_N_CTX = 512;

export interface WllamaRuntimeOptions {
  /** -1 = offload everything to WebGPU; 0 = CPU-only (fallback flavor). */
  gpuLayers?: number;
  assets?: LlmRuntimeAssets;
}

export async function createWllamaLlmRuntime(
  opts: WllamaRuntimeOptions = {},
): Promise<LlmRuntime> {
  const assets = opts.assets ?? defaultLlmRuntimeAssets();
  const gpuLayers = opts.gpuLayers ?? -1;
  // Lazy, isolated import — never loaded for Bergamot-only sessions.
  const { Wllama } = await import('@wllama/wllama');
  const wllama = new Wllama(
    { default: assets.wasmUrl },
    { suppressNativeLog: true, allowOffline: true },
  );
  // Same-origin compat build for Safari/WKWebView (no JSPI / relaxed SIMD).
  // Ignored by wllama on browsers that run the standard build.
  wllama.setCompat({ wasm: assets.compatWasmUrl });
  let loaded = false;

  return {
    kind: gpuLayers === 0 ? 'cpu' : 'webgpu',

    async load(model: Uint8Array | Blob): Promise<void> {
      // Issue #46 device QA: a file-backed Blob (OPFS) is passed through
      // UNCHANGED — the WebView pages the GGUF in lazily instead of holding
      // 462 MB in the JS heap (memory-backed loads were jetsam-killed). The
      // bytes path wraps the buffer without copying it.
      const blob = model instanceof Blob ? model : new Blob([model.buffer as ArrayBuffer]);
      diagLog(`llm: model bytes ready (${(blob.size / 1048576).toFixed(0)} MB), loading…`);
      await wllama.loadModel([blob], {
        n_ctx: LLM_N_CTX,
        n_gpu_layers: gpuLayers,
        // Use the GGUF-embedded Qwen3 chat template (jinja) and disable the
        // thinking mode — we need raw translations, not reasoning traces.
        jinja: true,
        warmup: false,
      });
      diagLog('llm: model LOADED ok');
      loaded = true;
    },

    async generate(request: LlmGenerateRequest): Promise<string> {
      if (!loaded) throw new Error('LLM runtime not loaded — call load() first');
      const response = await wllama.createChatCompletion({
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        stream: false,
        temperature: request.temperature ?? 0.1,
        max_tokens: request.maxTokens ?? 128,
        // Qwen3: disable the reasoning blocks for raw translation output.
        chat_template_kwargs: { enable_thinking: false },
      });
      return response.choices[0]?.message?.content ?? '';
    },

    async dispose(): Promise<void> {
      try {
        await wllama.exit();
      } catch {
        /* already exited — dispose must never throw */
      }
    },
  };
}
