/**
 * Issue #44 — visible LLM -> Bergamot fallback engine (AC-LLM-7/8).
 *
 * Wraps a primary MtEngine (the LLM engine) and, on the FIRST failure
 * (loadPair or translate — missing/corrupt pack, runtime boot failure,
 * generation error), switches permanently to a lazily-created fallback
 * engine (Bergamot). The switch is never silent:
 *   - onFallback receives the reason (UI banner + "Bergamot" indicator),
 *   - the failing operation is retried on the fallback engine, so the
 *     session still translates.
 * The Bergamot fallback is NOT booted until the LLM path actually fails
 * (AC-LLM-6: no Bergamot worker for healthy LLM sessions).
 */
import type { Lang, LangPair } from '../../shared/types';
import { translateWithTimings, type MtEngine, type TranslationResult } from '../translator';

/** Engines managed by the wrapper must be disposable (both real engines are). */
type DisposableMtEngine = MtEngine & { dispose(): void };

export interface FallbackMtEngineOptions {
  primary: DisposableMtEngine;
  /** Lazily builds the fallback engine (Bergamot) — created only on failure. */
  createFallback: () => DisposableMtEngine;
  /** Fires exactly once, when the first failure flips the active engine. */
  onFallback: (reason: string) => void;
}

export class FallbackMtEngine implements MtEngine {
  private active: DisposableMtEngine;
  private fallback: DisposableMtEngine | null = null;
  private fellBack = false;

  constructor(private readonly opts: FallbackMtEngineOptions) {
    this.active = opts.primary;
  }

  /** True once the fallback engine took over (drives the UI indicator). */
  get isFallbackActive(): boolean {
    return this.fellBack;
  }

  private async run<T>(op: (engine: DisposableMtEngine) => Promise<T>): Promise<T> {
    try {
      return await op(this.active);
    } catch (err) {
      if (this.fellBack) throw err; // fallback itself failed — surface it
      this.fellBack = true;
      const reason = err instanceof Error ? err.message : String(err);
      this.opts.onFallback(reason);
      this.fallback = this.opts.createFallback();
      this.active = this.fallback;
      return op(this.active);
    }
  }

  loadPair(pair: LangPair): Promise<void> {
    return this.run((engine) => engine.loadPair(pair));
  }

  translate(text: string, from: Lang, to: Lang): Promise<string> {
    return this.run((engine) => engine.translate(text, from, to));
  }

  /**
   * Pass-structure override: the primary (LLM) reports its own single direct
   * pass; the Bergamot fallback has no override and gets the generic pivot
   * orchestration — the #43 English-pivot behavior is preserved exactly
   * (AC-LLM-8: two legs, per-hop timings).
   */
  async translateWithTimings(text: string, from: Lang, to: Lang): Promise<TranslationResult> {
    return this.run((engine) =>
      engine.translateWithTimings
        ? engine.translateWithTimings(text, from, to)
        : translateWithTimings(engine, text, from, to),
    );
  }

  dispose(): void {
    // Tear down BOTH engines: the primary (even when it failed earlier —
    // its runtime/worker must not leak) and the fallback, when engaged.
    this.opts.primary.dispose();
    this.fallback?.dispose();
    this.fallback = null;
    this.active = this.opts.primary;
  }
}
