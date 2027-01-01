/**
 * Minimal WAV reader for the ASR bench (issue #51): walks the RIFF chunk
 * list (handles LIST/JUNK before fmt), supports PCM16 (say output) and
 * IEEE-float32 (FLEURS) formats, returns { sampleRate, channels, pcm } with
 * pcm = mono Float32Array at the file's sample rate.
 */
export function readWav(bytes) {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file');
  }
  let off = 12;
  let fmt = null;
  let dataOff = -1;
  let dataLen = -1;
  while (off + 8 <= bytes.length) {
    const id = bytes.toString('latin1', off, off + 4);
    const size = bytes.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = {
        audioFormat: bytes.readUInt16LE(off + 8),
        channels: bytes.readUInt16LE(off + 10),
        sampleRate: bytes.readUInt32LE(off + 12),
        bitsPerSample: bytes.readUInt16LE(off + 22),
      };
    } else if (id === 'data') {
      dataOff = off + 8;
      dataLen = Math.min(size, bytes.length - dataOff);
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || dataOff < 0) throw new Error('WAV missing fmt/data chunk');
  const n = Math.floor(dataLen / (fmt.bitsPerSample / 8));
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (fmt.audioFormat === 3 && fmt.bitsPerSample === 32) {
      pcm[i] = bytes.readFloatLE(dataOff + i * 4);
    } else if (fmt.audioFormat === 1 && fmt.bitsPerSample === 16) {
      pcm[i] = bytes.readInt16LE(dataOff + i * 2) / 32768;
    } else {
      throw new Error(`unsupported WAV format ${fmt.audioFormat}/${fmt.bitsPerSample}bit`);
    }
  }
  // tinyasr wants MONO 16k — the bench corpus is mono 16k already; downmix defensively
  if (fmt.channels > 1) {
    const mono = new Float32Array(Math.floor(n / fmt.channels));
    for (let i = 0; i < mono.length; i++) {
      let s = 0;
      for (let c = 0; c < fmt.channels; c++) s += pcm[i * fmt.channels + c];
      mono[i] = s / fmt.channels;
    }
    return { sampleRate: fmt.sampleRate, channels: 1, pcm: mono };
  }
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, pcm };
}
