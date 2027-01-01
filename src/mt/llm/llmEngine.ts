/**
 * Issue #44 — LlmMtEngine: the on-device LLM translation engine behind the
 * existing MtEngine interface (AC-LLM-1..3).
 *
 * - ONE direct pass per translate call — de<->vi never pivots through English.
 *   The optional `translateWithTimings` override (mt/translator.ts) reports
 *   exactly one PassTiming { from, to } so the pipeline's latency recorder
 *   sees a single-leg translation (AC-LLM-1) with NO pipeline changes.
 * - The #43 context window travels inside the prompt (AC-LLM-2): the pipeline
 *   hands over "ctx1\nctx2\nsentence" (buildContextAwareMtInput), the engine
 *   marks prior lines as context and translates only the last line.
 * - The engine returns "ctx1\nctx2\n<translation>" for context-carrying calls
 *   (verbatim input lines + the fresh translation) so the pipeline's existing
 *   stripContextTranslation picks EXACTLY the final-sentence translation —
 *   nothing the model produced is ever stripped, and no stripped-context
 *   artifact can reach the caption (AC-LLM-3). Single-line inputs (the
 *   provisional path) return the bare translation.
 */
import { AppError, ErrorCode } from '../../shared/errors';
import type { Lang, LangPair } from '../../shared/types';
import { isLlmPair, resolveLlmMtPackId } from '../../models/packIds';
import type { MtEngine, TranslationResult } from '../translator';
import { buildLlmPrompt, LLM_MAX_TOKENS, LLM_TEMPERATURE, parseContextInput, sanitizeLlmOutput } from './prompt';
import type { LlmRuntime, LlmRuntimeFactory, LlmModelHandle } from './runtime';
import { diagLog } from '../../shared/diag';

export interface LlmMtEngineDeps {
  /** Builds the runtime (WebGPU or Wllama CPU); injectable for tests. */
  createRuntime: LlmRuntimeFactory;
  /**
   * Issue #57 (AC-57-3): the LLM pack id to load — defaults to the RESOLVED
   * default (deviceMemory RAM threshold + rollout gate + override). The
   * engine context pins the session's resolved id explicitly so every tier
   * loads the SAME pack.
   */
  packId?: string;
  /** Loads the GGUF pack bytes from the ModelStore cache (SHA-verified). */
  loadPackBytes: (packId: string) => Promise<Uint8Array | undefined>;
  /**
   * Issue #46 device QA: preferred file-backed load (OPFS File). The wllama
   * model loader reads a file-backed Blob lazily — loading a 462 MB model
   * from an in-heap buffer jetsam-killed the WebView process. Optional; the
   * bytes path stays as the fallback (and for tests).
   */
  loadPackFile?: (packId: string) => Promise<File | undefined>;
  /**
   * Issue #49 (AC-NLM-2): path reference to the NATIVELY persisted GGUF —
   * tried FIRST when present (zero GGUF bytes over the bridge, mmap from
   * disk). The native runtime then loads by reference; when the native file
   * is missing the engine falls to the file/bytes paths (one-time persist
   * recovery, AC-NLM-4). Web-only sessions never inject it.
   */
  loadPackHandle?: (packId: string) => Promise<LlmModelHandle | undefined>;
  /** Injectable clock for the per-pass timing (tests). */
  now?: () => number;
}

export class LlmMtEngine implements MtEngine {
  private runtime: LlmRuntime | null = null;
  private loadPromise: Promise<void> | null = null;

  constructor(private readonly deps: LlmMtEngineDeps) {}

  async loadPair(pair: LangPair): Promise<void> {
    if (!isLlmPair(pair)) {
      throw new Error(`LlmMtEngine only serves de<->vi pairs, got '${pair}' (en pairs stay on Bergamot)`);
    }
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const packId = this.deps.packId ?? resolveLlmMtPackId();
      diagLog('llm: reading model pack from store…');
      // Issue #49 (AC-NLM-2/6): natively persisted GGUF first — load by
      // reference (packId + sha256), the weights are mmap'd from disk.
      const handle = await this.deps.loadPackHandle?.(packId);
      if (handle) {
        diagLog(`llm: native persisted model (${handle.packId}), creating runtime…`);
        const runtime = await this.deps.createRuntime();
        await runtime.load(handle);
        this.runtime = runtime;
        diagLog('llm: engine READY (native disk load)');
        return;
      }
      const file = await this.deps.loadPackFile?.(packId);
      if (file) {
        diagLog(`llm: file-backed pack (${(file.size / 1048576).toFixed(0)} MB), creating runtime…`);
        const runtime = await this.deps.createRuntime();
        await runtime.load(file);
        this.runtime = runtime;
        diagLog('llm: engine READY');
        return;
      }
      const bytes = await this.deps.loadPackBytes(packId);
      if (!bytes) {
        throw new AppError(
          ErrorCode.ModelNotInstalled,
          `LLM translation pack '${packId}' is not installed. Reconnect once so it can download, or clear and reinstall the models.`,
          true,
        );
      }
      diagLog('llm: creating runtime (worker + wasm)…');
      const runtime = await this.deps.createRuntime();
      await runtime.load(bytes);
      this.runtime = runtime;
      diagLog('llm: engine READY');
    })().catch((err: Error) => {
      // Allow a retry on the next call after a failed load (same pattern as
      // BergamotMtEngine's failed boot).
      this.loadPromise = null;
      this.runtime = null;
      throw err;
    });
    return this.loadPromise;
  }

  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    const runtime = this.runtime;
    if (!runtime) {
      throw new AppError(
        ErrorCode.ModelNotInstalled,
        `LLM runtime for ${from}->${to} is not loaded — call loadPair() first`,
        false,
      );
    }
    const { context, sentence } = parseContextInput(text);
    const prompt = buildLlmPrompt(context, sentence, from, to);
    diagLog(`llm: translating (${text.length} chars)…`);
    const raw = await runtime.generate({
      system: prompt.system,
      user: prompt.user,
      maxTokens: LLM_MAX_TOKENS,
      temperature: LLM_TEMPERATURE,
    });
    const translation = sanitizeLlmOutput(raw);
    diagLog('llm: translation done');
    // Context-carrying call: echo the input context lines verbatim ahead of
    // the fresh translation so the pipeline's stripContextTranslation extracts
    // exactly the final-sentence translation (AC-LLM-3, see file header).
    return context.length > 0 ? [...context, translation].join('\n') : translation;
  }

  /** Direct single-pass path (#44, AC-LLM-1): one translate, one timing. */
  async translateWithTimings(text: string, from: Lang, to: Lang): Promise<TranslationResult> {
    const startedAt = this.deps.now?.() ?? performance.now();
    const translated = await this.translate(text, from, to);
    return { text: translated, passes: [{ from, to, ms: (this.deps.now?.() ?? performance.now()) - startedAt }] };
  }

  dispose(): void {
    const runtime = this.runtime;
    this.runtime = null;
    this.loadPromise = null;
    if (runtime) {
      try {
        runtime.dispose();
      } catch {
        /* dispose must never throw */
      }
    }
  }
}
