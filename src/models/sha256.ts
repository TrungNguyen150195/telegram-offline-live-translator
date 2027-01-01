/**
 * Pure-JS incremental SHA-256 (issue #46, AC-DL-L2/L4).
 *
 * Why not `crypto.subtle.digest` on the whole buffer: WebKit's subtle-crypto
 * implementation makes an internal full copy of the input, so hashing a
 * ~1.3 GB pack peaked at ~1.45 GB and jetsamed WKWebView (issue #46). The
 * incremental form folds stream chunks (or bounded slices of an in-memory
 * buffer) into the running state with ZERO copies — a constant 64-byte
 * working set regardless of input size.
 *
 * Standard FIPS 180-4 SHA-256; correctness is pinned by NIST test vectors,
 * random-buffer cross-checks against WebCrypto, and the node-crypto oracle
 * in tests/helpers.ts.
 */

/** Round constants (fractional parts of cube roots of the first 64 primes). */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** 2^29 — dividing the byte count by it yields the high 32 bits of the bit length. */
const BIT_HI_UNIT = 0x20000000;

function rotr(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) | 0;
}

export class IncrementalSha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private digestCache: string | null = null;

  /** Fold more input into the running state. Zero copies (subarray views only). */
  update(data: Uint8Array): this {
    if (this.digestCache !== null) throw new Error('SHA-256 already finalized');
    this.totalBytes += data.byteLength;
    let offset = 0;
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, data.byteLength);
      this.block.set(data.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset = take;
      if (this.blockLen === 64) {
        this.compress(this.block);
        this.blockLen = 0;
      }
    }
    while (offset + 64 <= data.byteLength) {
      this.compress(data.subarray(offset, offset + 64));
      offset += 64;
    }
    if (offset < data.byteLength) {
      this.block.set(data.subarray(offset), 0);
      this.blockLen = data.byteLength - offset;
    }
    return this;
  }

  /** Hex digest (lowercase). Finalizes the instance; a later update() throws. */
  digestHex(): string {
    if (this.digestCache !== null) return this.digestCache;
    // 64-bit big-endian bit length from the exact byte count (doubles stay
    // exact far beyond any model-pack size).
    const bitHi = Math.floor(this.totalBytes / BIT_HI_UNIT);
    const bitLo = (this.totalBytes % BIT_HI_UNIT) * 8;

    // Padding: 0x80, zeros to 56, then the bit length (FIPS 180-4 §5.1.1).
    this.block[this.blockLen++] = 0x80;
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compress(this.block);
      this.blockLen = 0;
    }
    this.block.fill(0, this.blockLen, 56);
    this.block[56] = (bitHi >>> 24) & 0xff;
    this.block[57] = (bitHi >>> 16) & 0xff;
    this.block[58] = (bitHi >>> 8) & 0xff;
    this.block[59] = bitHi & 0xff;
    this.block[60] = (bitLo >>> 24) & 0xff;
    this.block[61] = (bitLo >>> 16) & 0xff;
    this.block[62] = (bitLo >>> 8) & 0xff;
    this.block[63] = bitLo & 0xff;
    this.compress(this.block);

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += (this.h[i] >>> 0).toString(16).padStart(8, '0');
    }
    this.digestCache = hex;
    return hex;
  }

  /** One FIPS 180-4 compression step over a full 64-byte block (a view — no copy). */
  private compress(block: Uint8Array): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = i * 4;
      w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) | 0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    const h = this.h;
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0;
    h[1] = (h[1] + b) | 0;
    h[2] = (h[2] + c) | 0;
    h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0;
    h[5] = (h[5] + f) | 0;
    h[6] = (h[6] + g) | 0;
    h[7] = (h[7] + hh) | 0;
  }
}
