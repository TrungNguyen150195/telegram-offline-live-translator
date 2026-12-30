// AudioWorklet processor: batches raw mic PCM and posts it to the main thread.
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.batch = [];
    this.batchSamples = 0;
    this.BATCH_TARGET = 2048; // ~128 ms at 16 kHz
    this.active = true;
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.active = false;
    };
  }

  process(inputs) {
    if (!this.active) return false;
    const input = inputs[0];
    const channel = input && input[0];
    if (channel && channel.length > 0) {
      this.batch.push(new Float32Array(channel));
      this.batchSamples += channel.length;
      if (this.batchSamples >= this.BATCH_TARGET) {
        const merged = new Float32Array(this.batchSamples);
        let offset = 0;
        for (const chunk of this.batch) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        // currentTime is in seconds on the AudioContext clock.
        this.port.postMessage({ type: 'pcm', samples: merged, timestampMs: currentTime * 1000 });
        this.batch = [];
        this.batchSamples = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-capture', PcmCaptureProcessor);
