/// <reference lib="webworker" />
// One mining thread. Two kinds of job, both double SHA-256:
//   bitcoin: an 80-byte Bitcoin block header (76-byte prefix + 4-byte nonce). Every hash is a real
//            attempt at the current Bitcoin block; a hash with `bits` zero bits is also an Ingot share.
//   ingot:   Ingot's own puzzle (32-byte prefix + 8-byte nonce), used when no Bitcoin job is available.
// Searches nonce = start, start+stride, ... `intensity` < 1 makes the thread rest between batches so
// a laptop stays cool.

import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils.js';
import { headerMiner, type HeaderMiner } from '../../../../packages/coin/src/btcminer.ts';

type Job = { jobId: number; kind: 'bitcoin' | 'ingot'; prefix: string; bits: number; start: number; stride: number; intensity: number };

let job: Job | null = null;
let running = false;

self.onmessage = (e: MessageEvent) => {
  const m = e.data;
  if (m.type === 'job') {
    job = m.job as Job;
    if (!running) void loop();
  } else if (m.type === 'intensity' && job) {
    job.intensity = m.intensity;
  } else if (m.type === 'stop') {
    job = null;
  }
};

function zeroBits(h: Uint8Array): number {
  let bits = 0;
  for (let i = 0; i < h.length; i++) {
    const b = h[i];
    if (b === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(b) - 24;
  }
  return bits;
}

async function loop() {
  running = true;
  const msg = new Uint8Array(40);
  const dv = new DataView(msg.buffer);
  let header: HeaderMiner | null = null;
  let current = -1;
  let nonce = 0;
  let spentUp = false;
  while (job) {
    const j = job;
    if (j.jobId !== current) {
      current = j.jobId;
      nonce = j.start;
      spentUp = false;
      if (j.kind === 'bitcoin') header = headerMiner(hexToBytes(j.prefix));
      else msg.set(hexToBytes(j.prefix), 0);
    }
    if (spentUp) {
      // every nonce of this header is tried: wait for the next job
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    const t0 = performance.now();
    let done: number;
    if (j.kind === 'bitcoin') {
      const batch = 16384;
      const from = nonce;
      nonce = header!.search(nonce, j.stride, batch, j.bits, (n) =>
        // shown the way block explorers show a Bitcoin hash: byte-reversed
        self.postMessage({ type: 'share', jobId: j.jobId, nonce: n, hash: bytesToHex(header!.hash(n).reverse()) }),
      );
      done = Math.round((nonce - from) / j.stride);
      if (nonce > 0xffffffff) {
        spentUp = true;
        self.postMessage({ type: 'exhausted', jobId: j.jobId });
      }
    } else {
      done = 4096;
      for (let i = 0; i < done; i++) {
        dv.setUint32(32, nonce >>> 0, true);
        dv.setUint32(36, Math.floor(nonce / 0x100000000) >>> 0, true);
        const h = sha256(sha256(msg));
        if (h[0] === 0 && zeroBits(h) >= j.bits) self.postMessage({ type: 'share', jobId: j.jobId, nonce, hash: bytesToHex(h) });
        nonce += j.stride;
      }
    }
    const spent = performance.now() - t0;
    self.postMessage({ type: 'progress', jobId: j.jobId, hashes: done });
    const rest = j.intensity >= 0.999 ? 0 : (spent * (1 - j.intensity)) / Math.max(0.05, j.intensity);
    await new Promise((r) => setTimeout(r, rest));
  }
  running = false;
}
