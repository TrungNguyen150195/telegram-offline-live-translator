/** Typed surface of the quality-curve benchmark (implementation: ./quality-curve.mjs). */
export declare const BUCKET_MS: number;
export declare const RATE_PRECISION: number;
export declare const RATIO_OUTLIER_MIN: number;
export declare const RATIO_OUTLIER_MAX: number;
export declare function round4(x: number | null | undefined): number | null;
export declare const GARBLE_FUNCTION_WORDS: Record<string, Set<string>>;
export declare function isGarbleToken(token: string, lang: string, prevToken?: string | null, runLength?: number): boolean;
export declare function garbleTokens(text: string, lang: string): string[];
export declare function sourceLangOf(pair: unknown): string | null;

export interface RatioPairStats {
  count: number;
  mean: number | null;
  median: number | null;
  outlierCount: number;
}

export interface LengthRatioStats {
  mean: number | null;
  median: number | null;
  outlierCount: number;
  byPair: Record<string, RatioPairStats>;
}

export interface BucketRow {
  index: number;
  startOffsetMinutes: number;
  segmentCount: number;
  zeroWordCount: number;
  meanWords: number | null;
  medianWords: number | null;
  fragmentCount: number;
  fragmentRate: number | null;
  garbleSignatures: number;
  garbleRate: number | null;
  lengthRatio: LengthRatioStats;
  nullTranslations: number;
  empty: boolean;
}

export interface SummaryRow {
  bucketCount: number;
  segmentCount: number;
  zeroWordCount: number;
  meanWords: number | null;
  medianWords: number | null;
  fragmentCount: number;
  fragmentRate: number | null;
  garbleSignatures: number;
  garbleRate: number | null;
  lengthRatio: LengthRatioStats;
  nullTranslations: number;
  pairs: string[];
}

export interface QualityReport {
  schema: string;
  bucketMinutes: number;
  ratePrecision: number;
  t0: number | null;
  entryCount: number;
  validEntryCount: number;
  invalidEntryCount: number;
  invalidIds: string[];
  buckets: BucketRow[];
  summary: SummaryRow;
}

export declare function buildQualityReport(entries: unknown): QualityReport;
export declare function reportToJson(report: QualityReport): string;
export declare function main(argv?: string[]): number;
