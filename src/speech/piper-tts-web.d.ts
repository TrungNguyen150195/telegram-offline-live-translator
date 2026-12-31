/**
 * Ambient module declaration for `piper-tts-web` (no shipped types).
 * Only the surface used by src/speech/neural.worker.ts is declared —
 * verified against piper-tts-web@1.1.2 sources.
 */
declare module 'piper-tts-web' {
  export interface PiperVoiceData {
    0: {
      audio: { sample_rate: number };
      inference: { noise_scale: number; length_scale: number; noise_w: number };
      speaker_id_map: Record<string, number>;
      num_speakers: number;
      phoneme_id_map: Record<string, number[]>;
      espeak: { voice: string };
      [key: string]: unknown;
    };
    1: Uint8Array;
    length: 2;
  }
  export declare class OnnxWebRuntime {
    constructor(opts?: { ort?: unknown; basePath?: string; numThreads?: number });
    destroy(): void;
    loadSession(voiceData: unknown): Promise<void>;
    generate(
      phonemeData: unknown,
      voiceData: unknown,
      speaker?: number,
    ): Promise<{ phonemeData: unknown; file: Blob; duration: number }>;
  }
  export declare class PhonemizeWebRuntime {
    constructor(opts?: { provider?: unknown; basePath?: string });
    destroy(): void;
    phonemize(text: string, voiceData: unknown): Promise<{ phoneme_ids: number[]; phonemes: string[]; text: string }>;
  }
  export declare class PiperWebEngine {
    constructor(opts?: {
      onnxRuntime?: OnnxWebRuntime;
      phonemizeRuntime?: PhonemizeWebRuntime;
      expressionRuntime?: unknown;
      voiceProvider?: { fetch(voice: string): Promise<unknown> };
    });
    destroy(): void;
    generate(text: string, voice: string, speaker?: number): Promise<{
      phonemeData: { phoneme_ids: number[]; phonemes: string[]; text: string };
      file: Blob;
      duration: number;
    }>;
    expressions(phonemeData: unknown, duration?: number): Promise<{ mouth: unknown[]; face: unknown[] }>;
  }
}
