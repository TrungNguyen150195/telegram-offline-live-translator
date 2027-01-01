/**
 * Issue #44 — visible LLM -> Bergamot fallback engine (AC-LLM-7/8).
 *
 * Wraps a primary MtEngine (the LLM engine) and, on failure (loadPair or
 * translate — missing/corrupt pack, runtime boot failure, generation error),
 * switches to a lazily-created fallback engine (Bergamot). The switch is
 * never silent:
 *   - onFallback receives the reason (UI banner + "Bergamot" indicator),
 *   - the failing operation is retried on the fallback engine, so the
 *     session still translates.
 * The Bergamot fallback is NOT booted until the LLM path actually fails
 * (AC-LLM-6: no Bergamot worker for healthy LLM sessions).
 *
 * Issue #65 (device QA "fix it completely") — the chain must never strand a
 * live session on a dead engine, and the UI must always name the engine that
 * is ACTUALLY translating:
 *   - a failure ON the fallback engine flips back to the primary and retries
 *     the operation there ONCE (a transient fallback hiccup — or the device's
 *     one-shot "LAST-CRASH: native: translate…" — must not kill translations
 *     for the rest of the session; the primary may simply work again),
 *   - when a primary settle happens after the fallback was engaged (or before
 *     the fallback ever served), onPrimaryActive fires so the UI indicator
 *     can correct a stale fallback label (the badge showed "Bergamot" while
 *     the Apple bridge was translating),
 *   - if the fallback BUILDER itself throws, the wrapper stays on the primary
 *     and the ORIGINAL primary error is surfaced (an unbuilt fallback was
 *     never announced as working; the root cause — e.g. the missing LLM pack
 *     id — is what reaches the banner, not fallback-internal noise like a
 *     missing 'bergamot-de-en' pivot leg),
 *   - a fallback op that fails flips back and the RETRIED primary error (the
 *     root cause) propagates when both paths fail — bounded, no loop,
 *   - onFallback still fires at most once per engagement (no banner spam).
 */
import type { Lang, LangPair } from '../../shared/types';
import { translateWithTimings, type MtEngine, type TranslationResult } from '../translator';

/** Engines managed by the wrapper must be disposable (both real engines are). */
type DisposableMtEngine = MtEngine & { dispose(): void };

export interface FallbackMtEngineOptions {
  primary: DisposableMtEngine;
  /** Lazily builds the fallback engine (Bergamot) — created only on failure. */
  createFallback: () => DisposableMtEngine;
  /** Fires at most once per fallback engagement, when the primary fails. */
  onFallback: (reason: string) => void;
  /**
   * Issue #65: fires when an operation settles successfully on the PRIMARY
   * engine after the fallback had been engaged (or before it ever served) —
   * the UI indicator corrects any stale fallback label to the engine that is
   * actually translating (the badge showed "Bergamot" while the Apple native
   * bridge was doing the work).
   */
  onPrimaryActive?: () => void;
}

export class FallbackMtEngine implements MtEngine {
  private active: DisposableMtEngine;
  private fallback: DisposableMtEngine | null = null;
  private fellBack = false;
  /**
   * Set when the fallback is ENGAGED and cleared when an op settles on it —
   * a subsequent successful primary settle is then a RECOVERY the UI must
   * hear about (onPrimaryActive). Also initially true: the first primary
   * settle confirms the real active engine to the indicator.
   */
  private primarySettleDirty = true;

  constructor(private readonly opts: FallbackMtEngineOptions) {
    this.active = opts.primary;
  }

  /** True once the fallback engine took over (drives the UI indicator). */
  get isFallbackActive(): boolean {
    return this.fellBack;
  }

  /** A primary settle after a fallback engagement is a visible recovery. */
  private notePrimarySettle(): void {
    if (!this.primarySettleDirty) return;
    this.primarySettleDirty = false;
    this.opts.onPrimaryActive?.();
  }

  private async run<T>(op: (engine: DisposableMtEngine) => Promise<T>): Promise<T> {
    try {
      const result = await op(this.active);
      if (this.active === this.opts.primary) this.notePrimarySettle();
      else this.primarySettleDirty = false; // the fallback is the confirmed server
      return result;
    } catch (err) {
      if (this.active !== this.opts.primary) {
        // The FALLBACK engine failed: flip back to the primary (issue #65 —
        // no permanent dead-end), tear the failed fallback down, and retry
        // the operation on the primary once. The retry's error — the ROOT
        // cause — propagates when the primary fails too (bounded: no loop).
        this.active = this.opts.primary;
        this.fellBack = false;
        this.disposeFallback();
        const retried = await op(this.active);
        this.notePrimarySettle();
        return retried;
      }
      // Primary failure -> lazily engage the fallback (announced once).
      const reason = err instanceof Error ? err.message : String(err);
      let fallbackEngine: DisposableMtEngine;
      try {
        fallbackEngine = this.opts.createFallback();
      } catch {
        // Fallback construction failed: stay on the primary and surface the
        // ORIGINAL error — the more actionable reason (issue #65).
        this.fellBack = false;
        throw err instanceof Error ? err : new Error(String(err));
      }
      if (!this.fellBack) {
        this.fellBack = true;
        this.opts.onFallback(reason);
      }
      this.primarySettleDirty = true;
      this.fallback = fallbackEngine;
      this.active = fallbackEngine;
      try {
        const result = await op(fallbackEngine);
        this.primarySettleDirty = false; // the fallback is the confirmed server
        return result;
      } catch {
        // The fallback engaged but the operation still failed on it: flip
        // back to the primary and retry ONCE (issue #65 — a transient
        // primary hiccup, e.g. the device's one-shot native crash, recovers
        // here instead of killing translations for the session).
        this.active = this.opts.primary;
        this.fellBack = false;
        this.disposeFallback();
        const retried = await op(this.active);
        this.notePrimarySettle();
        return retried;
      }
    }
  }

  /** Tear down an engaged-but-failed fallback engine (no leaked worker). */
  private disposeFallback(): void {
    try {
      this.fallback?.dispose();
    } catch {
      // dispose failures must not mask the engine error being surfaced
    }
    this.fallback = null;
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
