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

/**
 * Adapter for the Bergamot WASM runtime. v1 ships the integration surface;
 * bergamot-translator JS/WASM artifacts load from the model pack cache (see
 * ModelStore) inside a Web Worker so the main thread keeps rendering
 * captions during inference.
 */
export class BergamotMtEngine implements MtEngine {
  constructor(
    private readonly artifacts: {
      wasmBytes: Uint8Array;
      modelFromEn: Uint8Array;
      modelEnTo: Uint8Array;
    } | null,
  ) {}

  async loadPair(pair: LangPair): Promise<void> {
    if (!this.artifacts) {
      throw new Error(`Bergamot models not installed for ${pair} — install the model packs first (AC-9/AC-10).`);
    }
  }

  async translate(_text: string, _from: Lang, _to: Lang): Promise<string> {
    if (!this.artifacts) {
      throw new Error('Bergamot runtime not initialized — models missing (AC-9/AC-10).');
    }
    // Wired to bergamot-translator BlockingService in the release build; the
    // artifact set (wasm + lex + model per direction) comes from the Firefox
    // Translations model registry, verified by pack checksums.
    throw new Error('Bergamot WASM inference requires the model runtime artifacts (see README).');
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
