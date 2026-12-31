/**
 * Deterministic mock MT engine (dev/demo/test fallback). Prefixes the text
 * with the target language so the translation pipeline stays observable
 * without any WASM artifacts.
 */
import type { MtEngine } from './translator';
import type { Lang } from '../shared/types';

export class MockMtEngine implements MtEngine {
  async loadPair(): Promise<void> {
    /* no models needed */
  }

  async translate(text: string, _from: Lang, to: Lang): Promise<string> {
    return `[${to}] ${text}`;
  }
}
