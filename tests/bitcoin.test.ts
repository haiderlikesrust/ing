// Bitcoin headers: a real block, rebuilt the way a Stratum pool would hand it out, must hash to its
// real block hash. Block 125552 is used because it predates SegWit and has only four transactions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, hexToBytes, concatBytes } from '@noble/hashes/utils.js';
import {
  bitsNeeded, difficultyOf, displayHash, displayPrevHash, hashValue, headerHash, headerPrefix, headerZeroBits, heightFromCoinbase,
  looksLikeBitcoinAddress, networkHashrate, sha256d, subsidyBtc, targetFromBits, type StratumJob,
} from '../packages/coin/src/btc.ts';

const block = {
  hash: '00000000000000001e8d6829a8a21adc5d38d0a473b144b6765798e61f98bd1d',
  header: '0100000081cd02ab7e569e8bcd9317e2fe99f2de44d49ab2b8851ba4a308000000000000e320b6c2fffc8d750423db8b1eb942ae710e951ed797f7affc8892b0f1fc122bc7f5d74df2b9441a42a14695',
  previous: '00000000000008a3a41b85b8b29ad444def299fee21793cd8b9e567eab02cd81',
  bits: 440711666,
  nonce: 2504433986,
  timestamp: 1305998791,
  txids: [
    '51d37bdd871c9e1f4d5541be67a6ab625e32028744d7d4609d0c37747b40cd2d',
    '60c25dda8d41f8d3d7d5c6249e2ea1b05a25bf7ae2ad6d904b512b31f997e1a1',
    '01f314cdd8566d3e5dbdd97de2d9fbfbfd6873e916a00d48758282cbb81a45b9',
    'b519286a1040da6ad83c783eb2872659eaf57b1bec088e614776ffe7dc8f6d01',
  ],
  coinbase:
    '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff0804f2b9441a022a01ffffffff014034152a01000000434104d879d5ef8b70cf0a33925101b64429ad7eb370da8ad0b05c9cd60922c363a1eada85bcc2843b7378e226735048786c790b30b28438d22acfade24ef047b5f865ac00000000',
};

const le = (hex: string) => Uint8Array.from(hexToBytes(hex)).reverse();
const swapWords = (b: Uint8Array) => { const o = Uint8Array.from(b); for (let i = 0; i < o.length; i += 4) o.subarray(i, i + 4).reverse(); return o; };

/** The block as a pool would send it: payout transaction split around 4 bytes of extranonce inside its script. */
function asStratum(): { job: StratumJob; extranonce1: string; extranonce2: string } {
  const cut = block.coinbase.indexOf('441a022a');
  const ids = block.txids.map(le);
  return {
    job: {
      jobId: 'test',
      prevHash: bytesToHex(swapWords(le(block.previous))),
      coinb1: block.coinbase.slice(0, cut),
      coinb2: block.coinbase.slice(cut + 8),
      merkleBranch: [bytesToHex(ids[1]), bytesToHex(sha256d(concatBytes(ids[2], ids[3])))],
      version: '00000001',
      nbits: block.bits.toString(16).padStart(8, '0'),
      ntime: block.timestamp.toString(16).padStart(8, '0'),
      clean: true,
    },
    extranonce1: '441a',
    extranonce2: '022a',
  };
}

test('bitcoin: a real block rebuilt from a Stratum job hashes to its real block hash', () => {
  const { job, extranonce1, extranonce2 } = asStratum();
  const prefix = headerPrefix(job, extranonce1, extranonce2);
  assert.equal(bytesToHex(prefix), block.header.slice(0, 152));
  const hash = headerHash(prefix, block.nonce);
  assert.equal(displayHash(hash), block.hash);
  assert.equal(displayPrevHash(job), block.previous);

  const target = targetFromBits(job.nbits);
  assert.ok(hashValue(hash) <= target, 'the real block meets its own target');
  assert.equal(headerZeroBits(hash), 67);
  assert.equal(bitsNeeded(target), 49);
  assert.ok(Math.abs(difficultyOf(target) - 244112.487) < 0.01); // the published difficulty of that block
});

test('bitcoin: a different extranonce or nonce is a different header, and misses', () => {
  const { job, extranonce1 } = asStratum();
  const other = headerPrefix(job, extranonce1, '022b');
  assert.notEqual(bytesToHex(other), block.header.slice(0, 152));
  assert.ok(hashValue(headerHash(other, block.nonce)) > targetFromBits(job.nbits));
  const real = headerPrefix(job, extranonce1, '022a');
  assert.ok(hashValue(headerHash(real, block.nonce + 1)) > targetFromBits(job.nbits));
});

test('bitcoin: height, reward, hashrate and address shape', () => {
  // a modern payout transaction starts its script with the block height (BIP 34)
  const coinb1 = '01000000' + '01' + '00'.repeat(32) + 'ffffffff' + '1b' + '03' + '43f20e' + '00';
  assert.equal(heightFromCoinbase(coinb1), 979523);
  assert.equal(heightFromCoinbase(block.coinbase.slice(0, 100)), 440711666); // pre-BIP 34 blocks carry other data there
  assert.equal(subsidyBtc(979523), 3.125);
  assert.equal(subsidyBtc(125552), 50);
  assert.equal(Math.round(networkHashrate(244112.487) / 1e9), 1747); // 1,747 GH/s: the whole network in May 2011
  assert.ok(looksLikeBitcoinAddress('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'));
  assert.ok(looksLikeBitcoinAddress('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'));
  assert.ok(!looksLikeBitcoinAddress('5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9'));
});

test('bitcoin: the fast mining loop agrees with the plain hash, and finds the real nonce', async () => {
  const { headerMiner } = await import('../packages/coin/src/btcminer.ts');
  const { job, extranonce1, extranonce2 } = asStratum();
  const prefix = headerPrefix(job, extranonce1, extranonce2);
  const miner = headerMiner(prefix);
  for (const nonce of [0, 1, 255, 256, 65535, 0x7fffffff, 0x80000000, 0xffffffff, block.nonce]) {
    assert.equal(bytesToHex(miner.hash(nonce)), bytesToHex(headerHash(prefix, nonce)), `nonce ${nonce}`);
  }

  // every share the loop reports is real, and it misses none
  const found: number[] = [];
  const next = miner.search(3, 7, 60_000, 10, (n) => found.push(n));
  assert.equal(next, 3 + 7 * 60_000);
  const expected: number[] = [];
  for (let n = 3; n < next; n += 7) if (headerZeroBits(headerHash(prefix, n)) >= 10) expected.push(n);
  assert.deepEqual(found, expected);
  assert.ok(found.length > 20);

  // the nonce that made block 125552, found by the loop at Bitcoin's own difficulty for that block
  const hits: number[] = [];
  miner.search(block.nonce - 500, 1, 1000, 49, (n) => hits.push(n));
  assert.deepEqual(hits, [block.nonce]);

  // the search stops at the end of the 32-bit nonce space
  assert.ok(miner.search(0xfffffff0, 4, 100, 60, () => {}) > 0xffffffff);
});
