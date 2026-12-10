/// <reference lib="webworker" />
// One mining thread. Searches nonce = start, start+stride, ... for a SHA-256d
// hash with `bits` leading zero bits over (32-byte prefix || 8-byte nonce LE).
// `intensity` < 1 makes the thread rest between batches so a laptop stays cool.

import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils.js';

type Job = { jobId: number; prefix: string; bits: number; start: number; stride: number; intensity: number };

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
  let current = -1;
  let nonce = 0;
  while (job) {
    const j = job;
    if (j.jobId !== current) {
      current = j.jobId;
      msg.set(hexToBytes(j.prefix), 0);
      nonce = j.start;
    }
    const t0 = performance.now();
    const batch = 4096;
    for (let i = 0; i < batch; i++) {
      dv.setUint32(32, nonce >>> 0, true);
      dv.setUint32(36, Math.floor(nonce / 0x100000000) >>> 0, true);
      const h = sha256(sha256(msg));
      if (h[0] === 0 && zeroBits(h) >= j.bits) self.postMessage({ type: 'share', jobId: j.jobId, nonce, hash: bytesToHex(h) });
      nonce += j.stride;
    }
    const spent = performance.now() - t0;
    self.postMessage({ type: 'progress', jobId: j.jobId, hashes: batch });
    const rest = j.intensity >= 0.999 ? 0 : (spent * (1 - j.intensity)) / Math.max(0.05, j.intensity);
    // yield so `stop` / new jobs are seen; rest when throttled
    await new Promise((r) => setTimeout(r, rest));
  }
  running = false;
}
