/**
 * Microphone capture (AC-3, AC-4, AC-12, AC-16).
 *
 * getUserMedia -> AudioContext (16 kHz, TinyASR requirement) -> AudioWorklet
 * -> PCM chunks. stop() releases the MediaStreamTrack (OS mic indicator
 * turns off) and disconnects the worklet node.
 */
import { AppError, ErrorCode } from '../shared/errors';

export const ASR_SAMPLE_RATE = 16_000;

export interface PcmChunk {
  samples: Float32Array;
  /** AudioContext clock in ms when the chunk was captured. */
  timestampMs: number;
}

export interface MicCaptureDeps {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createAudioContext: () => AudioContext;
  workletUrl: string;
}

export interface CaptureSession {
  /** Idempotent; releases the track and disconnects the worklet (AC-4). */
  stop(): Promise<void>;
  readonly stream: MediaStream;
}

export class MicCapture {
  constructor(private readonly deps: MicCaptureDeps) {}

  async start(onPcm: (chunk: PcmChunk) => void): Promise<CaptureSession> {
    let stream: MediaStream;
    try {
      stream = await this.deps.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          autoGainControl: true,
          noiseSuppression: false,
          sampleRate: { ideal: ASR_SAMPLE_RATE },
        },
      });
    } catch (err) {
      // Map DOMException names to the AC-12 states.
      const name = (err as { name?: string }).name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new AppError(
          ErrorCode.MicPermissionDenied,
          'Microphone permission denied or blocked by the WebView.',
          false,
          err,
        );
      }
      throw new AppError(
        ErrorCode.MicUnavailable,
        'Microphone is unavailable or already in use.',
        true,
        err,
      );
    }

    const ctx = this.deps.createAudioContext();
    try {
      await ctx.audioWorklet.addModule(this.deps.workletUrl);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      await ctx.close().catch(() => undefined);
      throw new AppError(ErrorCode.FeatureUnsupported, 'AudioWorklet failed to load.', false, err);
    }

    const node = new AudioWorkletNode(ctx, 'pcm-capture', { numberOfOutputs: 1 });
    node.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type: string; samples?: Float32Array; timestampMs?: number };
      if (data.type === 'pcm' && data.samples) {
        onPcm({ samples: data.samples, timestampMs: data.timestampMs ?? 0 });
      }
    };

    const source = ctx.createMediaStreamSource(stream);
    // Mute sink: keeps the worklet graph live without echo.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);
    await ctx.resume().catch(() => undefined);

    let stopped = false;
    return {
      stream,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        node.port.postMessage('stop');
        source.disconnect();
        node.disconnect();
        mute.disconnect();
        // AC-4: release the OS mic immediately.
        stream.getTracks().forEach((t) => t.stop());
        await ctx.close().catch(() => undefined);
      },
    };
  }
}
