// The inner loop of Bitcoin mining, written for speed. A header is 80 bytes: the first 64 never change
// while searching, so their SHA-256 state (the "midstate") is computed once and every attempt costs two
// compressions instead of three. The server checks shares with a separate, general SHA-256.

const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const IV = new Int32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);

/** One SHA-256 compression: state `s` over the 16 words at the start of `w` (which is used as scratch), into `out`. */
function compress(s: Int32Array, w: Int32Array, out: Int32Array) {
  for (let i = 16; i < 64; i++) {
    const a = w[i - 15], b = w[i - 2];
    w[i] = (w[i - 16] + (((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)) + w[i - 7] + (((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10))) | 0;
  }
  let a = s[0], b = s[1], c = s[2], d = s[3], e = s[4], f = s[5], g = s[6], h = s[7];
  for (let i = 0; i < 64; i++) {
    const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
    const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  out[0] = (s[0] + a) | 0; out[1] = (s[1] + b) | 0; out[2] = (s[2] + c) | 0; out[3] = (s[3] + d) | 0;
  out[4] = (s[4] + e) | 0; out[5] = (s[5] + f) | 0; out[6] = (s[6] + g) | 0; out[7] = (s[7] + h) | 0;
}

const swap32 = (n: number) => ((n >>> 24) | ((n >>> 8) & 0xff00) | ((n << 8) & 0xff0000) | (n << 24)) | 0;

export interface HeaderMiner {
  /**
   * Try `count` nonces: start, start + stride, … (stopping at the end of the 32-bit nonce space).
   * Calls `found(nonce)` for every hash with at least `bits` leading zero bits, counted Bitcoin's way.
   * Returns the next nonce to try, which is above 0xffffffff once the space is used up.
   */
  search(start: number, stride: number, count: number, bits: number, found: (nonce: number) => void): number;
  /** The full hash for one nonce, in the byte order SHA-256 produces (block explorers show it reversed). */
  hash(nonce: number): Uint8Array;
}

/** Prepare a miner for one 76-byte header prefix. */
export function headerMiner(prefix76: Uint8Array): HeaderMiner {
  if (prefix76.length !== 76) throw new Error('A Bitcoin header prefix is 76 bytes');
  const dv = new DataView(prefix76.buffer, prefix76.byteOffset, 76);
  const w = new Int32Array(64);
  const mid = new Int32Array(8);
  for (let i = 0; i < 16; i++) w[i] = dv.getInt32(i * 4);
  compress(IV, w, mid);
  const t0 = dv.getInt32(64), t1 = dv.getInt32(68), t2 = dv.getInt32(72);
  const first = new Int32Array(8);
  const out = new Int32Array(8);

  function run(nonce: number) {
    // second block of the header: 12 bytes left over, the nonce, then padding for an 80-byte message
    w[0] = t0; w[1] = t1; w[2] = t2; w[3] = swap32(nonce);
    w[4] = 0x80000000 | 0; w[5] = 0; w[6] = 0; w[7] = 0; w[8] = 0; w[9] = 0; w[10] = 0; w[11] = 0; w[12] = 0; w[13] = 0; w[14] = 0; w[15] = 640;
    compress(mid, w, first);
    // second hash: the 32-byte result, padded
    w[0] = first[0]; w[1] = first[1]; w[2] = first[2]; w[3] = first[3]; w[4] = first[4]; w[5] = first[5]; w[6] = first[6]; w[7] = first[7];
    w[8] = 0x80000000 | 0; w[9] = 0; w[10] = 0; w[11] = 0; w[12] = 0; w[13] = 0; w[14] = 0; w[15] = 256;
    compress(IV, w, out);
  }

  /** Zero bits from the end of the hash backwards: Bitcoin reads the hash as a little-endian number. */
  function zeroBits() {
    let bits = 0;
    for (let i = 7; i >= 0; i--) {
      const word = swap32(out[i]);
      if (word === 0) {
        bits += 32;
        continue;
      }
      return bits + Math.clz32(word);
    }
    return bits;
  }

  return {
    search(start, stride, count, bits, found) {
      let nonce = start;
      for (let i = 0; i < count && nonce <= 0xffffffff; i++, nonce += stride) {
        run(nonce | 0);
        // the last output word holds the hash's most significant bytes; skip the full count unless it is promising
        if (bits >= 32 ? out[7] === 0 && zeroBits() >= bits : Math.clz32(swap32(out[7])) >= bits) found(nonce);
      }
      return nonce;
    },
    hash(nonce) {
      run(nonce | 0);
      const bytes = new Uint8Array(32);
      const o = new DataView(bytes.buffer);
      for (let i = 0; i < 8; i++) o.setInt32(i * 4, out[i]);
      return bytes;
    },
  };
}
