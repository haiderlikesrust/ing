// Bitcoin block headers, as a mining pool hands them out over Stratum. Shared by the server, which
// builds a header for each miner and checks what comes back, and the browser, which hashes it.
//
// A Bitcoin block is found by hashing its 80-byte header twice with SHA-256 until the result, read as
// a little-endian number, is at or below the network's target. Ingot's own shares use the same hash on
// the same header with a far easier target, so every share is also a real attempt at the block.

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';

/** One `mining.notify` from the pool. Field encodings are Stratum's own. */
export interface StratumJob {
  jobId: string;
  /** Previous block hash, as Stratum sends it: eight 4-byte words, each byte-swapped. */
  prevHash: string;
  /** The payout transaction, split around the extranonce. */
  coinb1: string;
  coinb2: string;
  merkleBranch: string[];
  /** Big-endian hex. */
  version: string;
  nbits: string;
  ntime: string;
  clean: boolean;
}

export const sha256d = (b: Uint8Array) => sha256(sha256(b));
const reversed = (b: Uint8Array) => Uint8Array.from(b).reverse();
/** Stratum's word order to the header's: swap the bytes inside every 4-byte word. */
function swapWords(hex: string): Uint8Array {
  const b = hexToBytes(hex);
  for (let i = 0; i + 3 < b.length; i += 4) b.subarray(i, i + 4).reverse();
  return b;
}

/**
 * The first 76 bytes of the block header for one miner. `extranonce1` is the pool's tag for our
 * connection and `extranonce2` ours for this miner: both sit inside the payout transaction, so every
 * miner hashes a different header. Only the 4-byte nonce at the end is left to search.
 */
export function headerPrefix(job: StratumJob, extranonce1: string, extranonce2: string): Uint8Array {
  let root = sha256d(hexToBytes(job.coinb1 + extranonce1 + extranonce2 + job.coinb2));
  for (const branch of job.merkleBranch) root = sha256d(concatBytes(root, hexToBytes(branch)));
  return concatBytes(reversed(hexToBytes(job.version)), swapWords(job.prevHash), root, reversed(hexToBytes(job.ntime)), reversed(hexToBytes(job.nbits)));
}

/** SHA-256d of the 80-byte header: the 76-byte prefix plus the nonce, little-endian. */
export function headerHash(prefix76: Uint8Array, nonce: number): Uint8Array {
  const header = new Uint8Array(80);
  header.set(prefix76, 0);
  new DataView(header.buffer).setUint32(76, nonce >>> 0, true);
  return sha256d(header);
}

/** Leading zero bits of a hash the way Bitcoin reads it: from the last byte backwards. */
export function headerZeroBits(hash: Uint8Array): number {
  let bits = 0;
  for (let i = hash.length - 1; i >= 0; i--) {
    if (hash[i] === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(hash[i]) - 24;
  }
  return bits;
}

/** The hash as the number Bitcoin compares against a target. */
export const hashValue = (hash: Uint8Array) => BigInt('0x' + bytesToHex(reversed(hash)));
/** The hash as block explorers print it. */
export const displayHash = (hash: Uint8Array) => bytesToHex(reversed(hash));
/** The previous block's hash as explorers print it, from Stratum's encoding. */
export const displayPrevHash = (job: StratumJob) => bytesToHex(reversed(swapWords(job.prevHash)));

/** The network target packed in a header's `nbits`. A block's hash must be at or below it. */
export function targetFromBits(nbits: string): bigint {
  const n = Number.parseInt(nbits, 16);
  const exponent = n >>> 24;
  const mantissa = BigInt(n & 0x007fffff);
  return exponent <= 3 ? mantissa >> BigInt(8 * (3 - exponent)) : mantissa << BigInt(8 * (exponent - 3));
}

/** Difficulty 1: the easiest target Bitcoin ever had. Difficulty N is this divided by N. */
export const DIFF1_TARGET = 0xffffn << 208n;
/** How many times harder than difficulty 1 a target (or a hash, read as a target) is. */
export const difficultyOf = (target: bigint) => (target === 0n ? Infinity : Number((DIFF1_TARGET * 1_000_000_000n) / target) / 1e9);
/** Zero bits a hash needs before it can be at or below this target. */
export const bitsNeeded = (target: bigint) => 256 - target.toString(2).length;
/** Hashes per second the whole network must be doing for blocks to arrive every ten minutes. */
export const networkHashrate = (difficulty: number) => (difficulty * 2 ** 32) / 600;
/** New bitcoins in a block at this height, before fees. Halves every 210,000 blocks. */
export const subsidyBtc = (height: number) => 50 / 2 ** Math.floor(height / 210_000);

/** The block height a pool is working on, read from the start of its payout transaction (BIP 34). */
export function heightFromCoinbase(coinb1: string): number | null {
  const b = hexToBytes(coinb1);
  // version(4) inputs(1) previous output(36) script length(1), then the script: a push of the height
  const n = b[42];
  if (b.length < 43 + n || n < 1 || n > 4) return null;
  let h = 0;
  for (let i = n - 1; i >= 0; i--) h = h * 256 + b[43 + i];
  return h;
}

/** Loose shape check for a mainnet Bitcoin address. The pool does the real validation. */
export const looksLikeBitcoinAddress = (a: string) => /^(bc1[02-9ac-hj-np-z]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,39})$/.test(a);
