// Coordinates the mining threads, fetches challenges and submits shares.
// Every challenge is checked against the server's ML-DSA-65 public key before
// a single hash is spent on it, so a spoofed server or tampered response can't
// steer your hashpower to someone else's address.

import { b64, verify, workPrefix, bytesToHex, type Signed } from '../../../../packages/pq/src/index.ts';
import { api, getMeta } from '../api.ts';

export interface Challenge {
  challengeId: string;
  launchId: string;
  address: string;
  seed: string;
  bits: number;
  epoch: number;
  issuedAt: number;
  expiresAt: number;
}

export interface MinerStats {
  running: boolean;
  threads: number;
  intensity: number;
  hashrate: number;
  hashes: number;
  accepted: number;
  rejected: number;
  bits: number;
  epoch: number;
  minerWork: number;
  epochWork: number;
  lastHash: string | null;
  challengeVerified: boolean;
  error: string | null;
  log: { at: number; text: string; kind: 'ok' | 'warn' | 'info' }[];
}

type Listener = (s: MinerStats) => void;

export class Miner {
  private workers: Worker[] = [];
  private challenge: Challenge | null = null;
  private jobId = 0;
  private refreshTimer: number | undefined;
  private rateWindow: { t: number; h: number }[] = [];
  private listeners = new Set<Listener>();
  private submitting = Promise.resolve();
  stats: MinerStats = {
    running: false, threads: 0, intensity: 1, hashrate: 0, hashes: 0, accepted: 0, rejected: 0,
    bits: 0, epoch: 0, minerWork: 0, epochWork: 0, lastHash: null, challengeVerified: false, error: null, log: [],
  };

  constructor(private launchId: string, private address: string) {}

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    fn(this.stats);
    return () => this.listeners.delete(fn);
  }

  private emit(patch: Partial<MinerStats> = {}) {
    this.stats = { ...this.stats, ...patch };
    for (const fn of this.listeners) fn(this.stats);
  }

  private note(text: string, kind: 'ok' | 'warn' | 'info' = 'info') {
    this.emit({ log: [{ at: Date.now(), text, kind }, ...this.stats.log].slice(0, 40) });
  }

  async start(threads: number, intensity: number) {
    if (this.stats.running) return;
    this.emit({ running: true, threads, intensity, error: null });
    for (let i = 0; i < threads; i++) {
      const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e) => this.onWorker(e.data);
      this.workers.push(w);
    }
    this.note(`Started ${threads} thread${threads > 1 ? 's' : ''}`, 'info');
    await this.newChallenge();
  }

  stop() {
    for (const w of this.workers) {
      w.postMessage({ type: 'stop' });
      w.terminate();
    }
    this.workers = [];
    clearTimeout(this.refreshTimer);
    this.challenge = null;
    this.rateWindow = [];
    this.emit({ running: false, hashrate: 0 });
    this.note('Stopped', 'info');
  }

  setIntensity(intensity: number) {
    for (const w of this.workers) w.postMessage({ type: 'intensity', intensity });
    this.emit({ intensity });
  }

  private async newChallenge() {
    if (!this.stats.running) return;
    try {
      const meta = await getMeta();
      const signed = await api<Signed<Challenge>>('/api/mine/challenge', { launchId: this.launchId, address: this.address });
      const ok = verify(b64.dec(meta.pq.challenge.publicKey), 'challenge', signed);
      const c = signed.payload;
      if (!ok || c.address !== this.address || c.launchId !== this.launchId) {
        this.emit({ challengeVerified: false, error: 'Challenge failed ML-DSA-65 verification — refusing to mine it.' });
        this.note('Rejected a challenge with a bad signature', 'warn');
        this.stop();
        return;
      }
      this.challenge = c;
      this.jobId++;
      const prefix = bytesToHex(workPrefix(c));
      this.workers.forEach((w, i) =>
        w.postMessage({ type: 'job', job: { jobId: this.jobId, prefix, bits: c.bits, start: i, stride: this.workers.length, intensity: this.stats.intensity } }),
      );
      this.emit({ bits: c.bits, epoch: c.epoch, challengeVerified: true, error: null });
      this.note(`Challenge ${c.challengeId.slice(0, 8)} · difficulty ${c.bits} bits · ML-DSA-65 ✓`, 'info');
      clearTimeout(this.refreshTimer);
      this.refreshTimer = window.setTimeout(() => this.newChallenge(), Math.max(5_000, c.expiresAt - Date.now() - 10_000));
    } catch (e: any) {
      this.emit({ error: e.message });
      this.note(e.message, 'warn');
      clearTimeout(this.refreshTimer);
      this.refreshTimer = window.setTimeout(() => this.newChallenge(), 8_000);
    }
  }

  private onWorker(m: any) {
    if (m.jobId !== this.jobId) return;
    if (m.type === 'progress') {
      const now = performance.now();
      this.rateWindow.push({ t: now, h: m.hashes });
      while (this.rateWindow.length && now - this.rateWindow[0].t > 5_000) this.rateWindow.shift();
      const span = Math.max(1, now - (this.rateWindow[0]?.t ?? now));
      const total = this.rateWindow.reduce((s, x) => s + x.h, 0);
      this.stats.hashes += m.hashes;
      // throttle UI updates
      if (!this.lastEmit || now - this.lastEmit > 250) {
        this.lastEmit = now;
        this.emit({ hashrate: (total / span) * 1000 });
      }
    } else if (m.type === 'share') {
      const c = this.challenge;
      if (!c) return;
      // shares submit in order; a retarget swaps the challenge between them
      this.submitting = this.submitting.then(() => this.submit(c, m.nonce, m.hash));
    }
  }
  private lastEmit = 0;

  private async submit(c: Challenge, nonce: number, hash: string) {
    if (this.challenge?.challengeId !== c.challengeId) return;
    try {
      const r = await api<any>('/api/mine/share', { challengeId: c.challengeId, nonce });
      this.emit({ accepted: this.stats.accepted + 1, minerWork: r.minerWork, epochWork: r.epochWork, epoch: r.epoch, lastHash: hash });
      this.note(`Share accepted · ${hash.slice(0, 18)}…`, 'ok');
      if (r.retarget) await this.newChallenge();
    } catch (e: any) {
      this.emit({ rejected: this.stats.rejected + 1 });
      this.note(`Share rejected: ${e.message}`, 'warn');
      if (/expired|Unknown/.test(e.message)) await this.newChallenge();
    }
  }
}
