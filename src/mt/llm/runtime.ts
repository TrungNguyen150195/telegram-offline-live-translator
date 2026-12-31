/**
 * Issue #44 — LLM runtime abstraction.
 *
 * An LlmRuntime is a loaded instruct model that answers bounded chat-style
 * generations. Two runtimes share ONE GGUF file (#44 packaging):
 *   - WebGPU (primary, iOS 26 WKWebView): wllama's llama.cpp build with GPU
 *     offload (n_gpu_layers > 0) — indicator "LLM · WebGPU".
 *   - Wllama CPU (fallback): the same llama.cpp WASM, n_gpu_layers = 0 —
 *     indicator "LLM · CPU".
 *
 * Inference runs inside wllama's own dedicated worker(s) spawned by the
 * library, keeping the main thread free (same off-thread contract as the
 * Bergamot worker). The runtime is injectable so tests drive the engine
 * headless with a scripted fake.
 */

/** A chat-style generation request (already built by the prompt layer). */
export interface LlmGenerateRequest {
  system: string;
  user: string;
  /** Hard cap on generated tokens (bounded latency / KV cache). */
  maxTokens?: number;
  /** Sampling temperature (default: near-greedy for translation). */
  temperature?: number;
}

export interface LlmRuntime {
  /** Which runtime flavor this instance runs — drives the engine indicator. */
  readonly kind: 'webgpu' | 'cpu';
  /** Load the GGUF weights (bytes from the ModelStore cache — offline). */
  load(model: Uint8Array | Blob): Promise<void>;
  /** One bounded generation; resolves with the raw model output. */
  generate(request: LlmGenerateRequest): Promise<string>;
  /** Terminate the runtime worker(s) and free the weights/KV cache. */
  dispose(): void;
}

/** Async factory — the wllama module is dynamically imported (lazy chunk). */
export type LlmRuntimeFactory = () => Promise<LlmRuntime>;
