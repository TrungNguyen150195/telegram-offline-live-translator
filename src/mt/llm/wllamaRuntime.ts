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

/** Context window: system + 2 context sentences + sentence fits easily. */
const LLM_N_CTX = 2048;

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

    async load(modelBytes: Uint8Array): Promise<void> {
      // Copy into a plain ArrayBuffer: the pack bytes must stay owned by the
      // caller-agnostic Blob (wllama transfers/slices internally).
      const copy = new Uint8Array(modelBytes.byteLength);
      copy.set(modelBytes);
      await wllama.loadModel([new Blob([copy.buffer])], {
        n_ctx: LLM_N_CTX,
        n_gpu_layers: gpuLayers,
        // Use the GGUF-embedded Qwen3 chat template (jinja) and disable the
        // thinking mode — we need raw translations, not reasoning traces.
        jinja: true,
        warmup: false,
      });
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
