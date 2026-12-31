/**
 * MT layer (AC-6, AC-7). Bergamot/Marian WASM (Firefox Translations models)
 * plugs in behind MtEngine; de<->vi runs as two passes via English inside the
 * same runtime (BA Resolved Decision 6) — transparent to the user.
 */
import type { Lang, LangPair } from '../shared/types';
import { pivotPath } from '../shared/languages';
import type { PassTiming } from '../shared/latency';

export interface MtEngine {
  /** One MT pass: translate text from -> to. Must be stateless per call. */
  translate(text: string, from: Lang, to: Lang): Promise<string>;
  /** Preload the models required for a pair (no-op when already loaded). */
  loadPair(pair: LangPair): Promise<void>;
  /**
   * Optional per-engine pass-structure override (issue #44). Engines whose
   * pass structure differs from the generic pivotPath walk (the LLM engine's
   * DIRECT single-pass de<->vi — no English pivot) implement this; the free
   * translateWithTimings delegates here so the pipeline needs no changes.
   * The returned passes feed the AC-11 latency recorder as-is.
   */
  translateWithTimings?(text: string, from: Lang, to: Lang): Promise<TranslationResult>;
}

export interface TranslationResult {
  text: string;
  /** Timings for each pass (1 direct, 2 pivot) for QA (AC-7). */
  passes: PassTiming[];
}

export class PivotTranslator implements MtEngine {
  constructor(
    private readonly direct: MtEngine,
    private readonly now: () => number = () => performance.now(),
  ) {}

  async loadPair(pair: LangPair): Promise<void> {
    await this.direct.loadPair(pair);
  }

  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    const result = await this.translateWithTimings(text, from, to);
    return result.text;
  }

  async translateWithTimings(text: string, from: Lang, to: Lang): Promise<TranslationResult> {
    // Delegate to engines that own their pass structure (#44 direct LLM path).
    if (this.direct.translateWithTimings) return this.direct.translateWithTimings(text, from, to);
    const path = pivotPath(from, to);
    const passes: PassTiming[] = [];
    let current = text;
    for (let i = 0; i < path.length - 1; i++) {
      const startedAt = this.now();
      current = await this.direct.translate(current, path[i], path[i + 1]);
      passes.push({ from: path[i], to: path[i + 1], ms: this.now() - startedAt });
    }
    return { text: current, passes };
  }
}

/** Free function so any MtEngine can be orchestrated with per-pass timings;
 * PivotTranslator delegates here. */
export async function translateWithTimings(
  engine: MtEngine,
  text: string,
  from: Lang,
  to: Lang,
  now: () => number = () => performance.now(),
): Promise<TranslationResult> {
  // Delegate to engines that own their pass structure (#44 direct LLM path —
  // exactly ONE pass for de<->vi, no English pivot legs in the timings).
  if (engine.translateWithTimings) return engine.translateWithTimings(text, from, to);
  const path = pivotPath(from, to);
  const passes: PassTiming[] = [];
  let current = text;
  for (let i = 0; i < path.length - 1; i++) {
    const startedAt = now();
    current = await engine.translate(current, path[i], path[i + 1]);
    passes.push({ from: path[i], to: path[i + 1], ms: now() - startedAt });
  }
  return { text: current, passes };
}
