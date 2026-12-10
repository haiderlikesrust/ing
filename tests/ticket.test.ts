// The Bitcoin ticket end to end, against a pool that runs inside the test. The pool hands out block
// 125552 exactly as it was mined in 2011, so the test can do what no browser ever will: find it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { openDb } from '../apps/server/src/db.ts';
import { createMining, type BlockFound } from '../apps/server/src/mining.ts';
import { createBitcoinFeed } from '../apps/server/src/bitcoin.ts';
import { generateSigningKey, verify, workHash, workPrefix, leadingZeroBits } from '../packages/pq/src/index.ts';
import { difficultyOf, hashValue, headerHash, headerPrefix, sha256d, type StratumJob } from '../packages/coin/src/btc.ts';
import { headerMiner } from '../packages/coin/src/btcminer.ts';

const MINER = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9';
const REAL = {
  hash: '00000000000000001e8d6829a8a21adc5d38d0a473b144b6765798e61f98bd1d',
  previous: '00000000000008a3a41b85b8b29ad444def299fee21793cd8b9e567eab02cd81',
  nonce: 2504433986,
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

/** Block 125552 as a Stratum job. With extranonce1 441a and extranonce2 022a it is the real block. */
function realJob(): StratumJob {
  const cut = REAL.coinbase.indexOf('441a022a');
  const ids = REAL.txids.map(le);
  return {
    jobId: 'b125552', prevHash: bytesToHex(swapWords(le(REAL.previous))), coinb1: REAL.coinbase.slice(0, cut), coinb2: REAL.coinbase.slice(cut + 8),
    merkleBranch: [bytesToHex(ids[1]), bytesToHex(sha256d(concatBytes(ids[2], ids[3])))], version: '00000001', nbits: '1a44b9f2', ntime: '4dd7f5c7', clean: true,
  };
}

/** A solo pool, as much of one as the feed talks to: it checks every submitted share by rebuilding the header itself. */
async function fakePool(difficulty: number) {
  const job = realJob();
  const submitted: { extranonce2: string; nonce: number; difficulty: number }[] = [];
  let authorizedAs = '';
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    sockets.add(s);
    let buffer = '';
    const send = (m: unknown) => s.write(JSON.stringify(m) + '\n');
    s.on('error', () => {});
    s.on('data', (d) => {
      buffer += d;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const m = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (m.method === 'mining.subscribe') send({ id: m.id, result: [[['mining.notify', 'x']], '441a', 2], error: null });
        else if (m.method === 'mining.authorize') {
          authorizedAs = m.params[0];
          send({ id: m.id, result: true, error: null });
          send({ id: null, method: 'mining.set_difficulty', params: [difficulty] });
          send({ id: null, method: 'mining.notify', params: [job.jobId, job.prevHash, job.coinb1, job.coinb2, job.merkleBranch, job.version, job.nbits, job.ntime, true] });
        } else if (m.method === 'mining.submit') {
          const [, jobId, extranonce2, ntime, nonceHex] = m.params;
          const nonce = Number.parseInt(nonceHex, 16);
          const got = difficultyOf(hashValue(headerHash(headerPrefix({ ...job, ntime }, '441a', extranonce2), nonce)));
          submitted.push({ extranonce2, nonce, difficulty: got });
          send({ id: m.id, result: jobId === job.jobId && got >= difficulty, error: null });
        } else send({ id: m.id, result: true, error: null });
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { port, submitted, user: () => authorizedAs, close: () => { for (const s of sockets) s.destroy(); server.close(); } };
}

async function setup(poolDifficulty: number, address = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa') {
  const dir = mkdtempSync(join(tmpdir(), 'ingot-ticket-'));
  const db = openDb(join(dir, 'test.db'));
  const cols = db.prepare('PRAGMA table_info(launches)').all() as { name: string; notnull: number; dflt_value: unknown; type: string }[];
  const row: Record<string, unknown> = { id: 'coin', name: 'Coin', symbol: 'COIN', status: 'live', epoch: 7, epoch_seconds: 60, emission_bps: 200, epoch_started: Date.now(), created_at: Date.now() };
  for (const c of cols) if (!(c.name in row) && c.notnull && c.dflt_value === null) row[c.name] = /INT|REAL/i.test(c.type) ? 0 : '';
  db.prepare(`INSERT INTO launches (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...(Object.values(row) as any[]));

  const pool = await fakePool(poolDifficulty);
  const feed = createBitcoinFeed({ pool: `127.0.0.1:${pool.port}`, address, worker: 'test', log: () => {} });
  const blocks: BlockFound[] = [];
  const key = generateSigningKey('ML-DSA-65');
  const mining = createMining(db, key, { feed, onBlock: (b) => blocks.push(b) });
  feed.start();
  for (let i = 0; i < 200 && !feed.status().connected; i++) await new Promise((r) => setTimeout(r, 10));
  return { db, pool, feed, mining, blocks, key, done: () => { feed.stop(); pool.close(); db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
async function withTicket(args: [number, string?], body: (t: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const t = await setup(...args);
  try {
    await body(t);
  } finally {
    t.done();
  }
}
const settle = () => new Promise((r) => setTimeout(r, 60));

test('ticket: challenges carry a signed Bitcoin header, and shares on it are paid like any other', () => withTicket([1 / 2 ** 17], async (t) => {
  assert.equal(t.pool.user(), '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa.test');

  const signed = t.mining.issue('coin', MINER, '10.0.0.1', true);
  assert.ok(verify(t.key.publicKey, 'challenge', signed));
  const c = signed.payload;
  assert.equal(c.btc!.header.length, 152);
  assert.equal(c.btc!.header, bytesToHex(headerPrefix(realJob(), '441a', '0001')));
  assert.equal(c.btc!.needBits, 49);

  const found: number[] = [];
  headerMiner(hexToBytes(c.btc!.header)).search(0, 1, 4_000_000, c.bits, (n) => found.length < 3 && found.push(n));
  assert.equal(found.length, 3);
  const r = t.mining.submit(c.challengeId, found[0]);
  assert.equal(r.credited, 2 ** c.bits);
  assert.equal(r.minerWork, 2 ** c.bits);
  assert.ok(r.btc!.bits >= c.bits);
  assert.equal(r.btc!.block, false);
  assert.equal(r.btc!.refresh, false);
  assert.match(r.hash, /^0000/); // shown the way Bitcoin shows hashes

  // the same nonce twice, a nonce that is not a share, and a nonce outside a header's 32 bits
  assert.throws(() => t.mining.submit(c.challengeId, found[0]), /Duplicate/);
  let miss = 0;
  while (found.includes(miss) || headerHash(hexToBytes(c.btc!.header), miss)[31] === 0) miss++;
  assert.throws(() => t.mining.submit(c.challengeId, miss), /difficulty/);
  assert.throws(() => t.mining.submit(c.challengeId, 2 ** 32), /Bad nonce/);

  // every share clears this pool's (tiny) difficulty, so the pool heard about it and agreed with the hash
  t.mining.submit(c.challengeId, found[1]);
  await settle();
  assert.deepEqual(t.pool.submitted.map((s) => [s.extranonce2, s.nonce]), [['0001', found[0]], ['0001', found[1]]]);
  assert.deepEqual([t.feed.status().sharesSent, t.feed.status().sharesAccepted], [2, 2]);
  assert.equal(t.blocks.length, 0);

  const best = t.db.prepare('SELECT * FROM btc_best').all() as any[];
  assert.equal(best.length, 1);
  assert.equal(best[0].address, MINER);
  assert.equal(best[0].bits, Math.max(r.btc!.bits, t.mining.submit(c.challengeId, found[2]).btc!.best));
}));

test('ticket: two miners never get the same header, and a share below the pool difficulty stays here', () => withTicket([1], async (t) => {
  const a = t.mining.issue('coin', MINER, '10.0.0.1', true).payload;
  const b = t.mining.issue('coin', MINER, '10.0.0.2', true).payload;
  assert.notEqual(a.btc!.header, b.btc!.header);

  const found: number[] = [];
  headerMiner(hexToBytes(a.btc!.header)).search(0, 1, 4_000_000, a.bits, (n) => found.length < 1 && found.push(n));
  assert.ok(t.mining.submit(a.challengeId, found[0]).ok);
  await settle();
  assert.equal(t.pool.submitted.length, 0); // 16 zero bits is far below difficulty 1 (32 bits)
}));

test('ticket: a page from before the ticket, or a missing pool, still mines Ingot\'s own puzzle', () => withTicket([1], async (t) => {
  const old = t.mining.issue('coin', MINER, '10.0.0.1').payload; // no `bitcoin: true` in the request
  assert.equal(old.btc, undefined);
  let nonce = 0;
  const prefix = workPrefix(old);
  while (leadingZeroBits(workHash(prefix, nonce)) < old.bits) nonce++;
  assert.equal(t.mining.submit(old.challengeId, nonce).btc, undefined);

  t.pool.close();
  await settle();
  assert.equal(t.feed.status().connected, false);
  assert.equal(t.mining.issue('coin', MINER, '10.0.0.2', true).payload.btc, undefined);
}));

test('ticket: no payout address means no pool connection at all', () => withTicket([1, ''], async (t) => {
  assert.equal(t.feed.enabled, false);
  assert.equal(t.pool.user(), '');
  assert.equal(t.mining.issue('coin', MINER, '10.0.0.1', true).payload.btc, undefined);
}));

test('ticket: a hash that meets Bitcoin\'s own target is sent to the pool and reported as a block', () => withTicket([1], async (t) => {
  // the real block used extranonce2 022a: the 554th header this connection hands out
  let c = t.mining.issue('coin', MINER, 'ip-0', true).payload;
  for (let i = 1; i < 0x022a; i++) c = t.mining.issue('coin', MINER, `ip-${i}`, true).payload;
  assert.equal(c.btc!.header, '0100000081cd02ab7e569e8bcd9317e2fe99f2de44d49ab2b8851ba4a308000000000000e320b6c2fffc8d750423db8b1eb942ae710e951ed797f7affc8892b0f1fc122bc7f5d74df2b9441a');

  const r = t.mining.submit(c.challengeId, REAL.nonce);
  assert.equal(r.hash, REAL.hash);
  assert.deepEqual(r.btc, { bits: 67, best: 67, block: true, refresh: false });
  await settle();
  assert.deepEqual(t.pool.submitted.map((s) => [s.extranonce2, s.nonce]), [['022a', REAL.nonce]]);
  assert.ok(t.pool.submitted[0].difficulty >= 244112);
  assert.deepEqual(t.blocks.map(({ height, ...b }) => b), [{ hash: REAL.hash, launchId: 'coin', epoch: 7, address: MINER, accepted: true }]);
}));
