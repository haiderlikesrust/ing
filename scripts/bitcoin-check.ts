// Proves the Bitcoin ticket end to end against a real pool: connects the same way the server does,
// builds headers with the same code, mines on this machine until one hash is good enough for the pool
// to want it, submits it and reports whether the pool accepted it. An accepted share means the pool
// rebuilt the exact header we hashed, which is what would have to happen for a block to count.
//
//   node scripts/bitcoin-check.ts <bitcoin address> [pool host:port] [threads]
//
// Nothing is paid or spent. At pool difficulty 1 this takes a few minutes on a desktop.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { hexToBytes } from '@noble/hashes/utils.js';
import { headerMiner } from '../packages/coin/src/btcminer.ts';

if (!isMainThread) {
  const { header, start, stride, bits } = workerData as { header: string; start: number; stride: number; bits: number };
  const miner = headerMiner(hexToBytes(header));
  let nonce = start;
  while (nonce <= 0xffffffff) {
    nonce = miner.search(nonce, stride, 500_000, bits, (n) => parentPort!.postMessage({ found: n }));
    parentPort!.postMessage({ hashes: 500_000 });
  }
  parentPort!.postMessage({ done: true });
} else {
  const { createBitcoinFeed } = await import('../apps/server/src/bitcoin.ts');
  const { difficultyOf, displayHash, hashValue, headerHash } = await import('../packages/coin/src/btc.ts');
  const [address, pool = 'public-pool.io:21496', threadsArg] = process.argv.slice(2);
  if (!address) {
    console.error('usage: node scripts/bitcoin-check.ts <bitcoin address> [pool host:port] [threads]');
    process.exit(1);
  }
  const threads = Number(threadsArg) || Math.max(1, availableParallelism() - 2);
  const feed = createBitcoinFeed({ pool, address, worker: 'check' });
  feed.start();
  for (let i = 0; i < 100 && !feed.status().connected; i++) await new Promise((r) => setTimeout(r, 200));
  const s = feed.status();
  if (!s.connected) {
    console.error(`No job from ${pool} after 20 s. Is the address a mainnet Bitcoin address the pool accepts?`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 1500)); // let the pool settle on a share difficulty
  const poolDifficulty = feed.poolDifficulty();
  const bits = Math.max(1, Math.floor(32 + Math.log2(poolDifficulty)));
  console.log(`block ${s.height} on ${s.previousBlock}\na Bitcoin block needs ${s.needBits} zero bits · the pool wants to hear about ${bits} (difficulty ${poolDifficulty})`);
  if (bits > 36) {
    console.error('That is too hard to reach on one computer in reasonable time. Try a pool that accepts difficulty 1, such as public-pool.io:21496.');
    process.exit(1);
  }

  const started = Date.now();
  let hashes = 0;
  let settled = false;
  const tick = setInterval(() => {
    const secs = (Date.now() - started) / 1000;
    const rate = hashes / secs;
    console.log(`  ${(rate / 1e6).toFixed(1)} MH/s · ${Math.round(secs)} s · about ${Math.round((2 ** 32 * poolDifficulty) / rate)} s expected in total`);
  }, 15_000);

  while (!settled) {
    const work = feed.work();
    if (!work) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    const header = hexToBytes(work.header);
    await new Promise<void>((next) => {
      let live = threads;
      const workers = Array.from({ length: threads }, (_, i) => new Worker(new URL(import.meta.url), { workerData: { header: work.header, start: i, stride: threads, bits } }));
      const stop = () => { clearInterval(watch); for (const w of workers) void w.terminate(); next(); };
      // Bitcoin moved on: this header can no longer be accepted
      const watch = setInterval(() => feed.stale(work.job) && stop(), 1000);
      for (const w of workers) {
        w.on('message', async (m) => {
          if (m.hashes) hashes += m.hashes;
          if (m.done && --live === 0) stop();
          if (m.found !== undefined && !settled) {
            const hash = headerHash(header, m.found);
            if (difficultyOf(hashValue(hash)) < poolDifficulty) return;
            settled = true;
            console.log(`\nfound ${displayHash(hash)}\n  difficulty ${difficultyOf(hashValue(hash)).toFixed(2)} after ${Math.round((Date.now() - started) / 1000)} s · sending it to the pool`);
            const ok = await feed.submit(work.job, m.found);
            console.log(ok ? 'ACCEPTED: the pool rebuilt the same header and agrees with the hash.' : 'REJECTED by the pool (a new Bitcoin block may have arrived in the same second; run it again).');
            process.exitCode = ok ? 0 : 2;
            stop();
          }
        });
      }
    });
  }
  clearInterval(tick);
  feed.stop();
}
