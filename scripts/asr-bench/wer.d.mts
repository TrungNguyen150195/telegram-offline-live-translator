/** Typed surface of the pinned WER tooling (implementation: ./wer.mjs). */
export declare function normalizeForWer(text: string): string;
export declare function wordEditDistance(a: string[], b: string[]): number;
export interface WerResult {
  distance: number;
  refWords: number;
  hypWords: number;
  wer: number;
}
export declare function clipWer(reference: string, hypothesis: string): WerResult;
export declare function wordCount(text: string): number;
export declare function isGarbledClip(wer: number): boolean;
export declare function isFragmentFinal(text: string): boolean;
