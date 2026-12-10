// The Bitcoin job feed. Keeps one Stratum connection to a solo mining pool open, hands out a unique
// Bitcoin block header for every mining challenge, and passes on any share good enough for the pool.
//
// A solo pool builds block templates for us: the block reward is paid to BTC_PAYOUT_ADDRESS (the
// Stratum username) if one of our hashes ever meets Bitcoin's own target. No Bitcoin key lives here.
// Without a payout address, or while the pool is unreachable, mining falls back to Ingot's own puzzle.

import { connect, type Socket } from 'node:net';
import {
  bitsNeeded, difficultyOf, displayPrevHash, headerPrefix, heightFromCoinbase, networkHashrate, subsidyBtc, targetFromBits, type StratumJob,
} from '../../../packages/coin/src/btc.ts';
import { bytesToHex } from '../../../packages/pq/src/index.ts';

export interface BitcoinWork {
  /** 76 bytes, hex: the block header without its nonce. */
  header: string;
  height: number;
  /** Zero bits a hash needs to be a Bitcoin block. */
  needBits: number;
  /** What the pool needs back if a share is worth submitting. */
  job: { id: string; extranonce2: string; ntime: string; prev: string; session: number };
}

export interface BitcoinStatus {
  enabled: boolean;
  connected: boolean;
  pool: string;
  address: string;
  height: number | null;
  /** The block being built on. */
  previousBlock: string | null;
  needBits: number | null;
  difficulty: number | null;
  networkHashrate: number | null;
  rewardBtc: number | null;
  /** Difficulty the pool wants before it hears about a share. */
  poolDifficulty: number;
  sharesSent: number;
  sharesAccepted: number;
}

const JOB_MAX_AGE_MS = 5 * 60_000; // pools refresh jobs every minute or so; older than this means the feed is stuck

export function createBitcoinFeed(opts: { pool: string; address: string; worker: string; log?: (line: string) => void }) {
  const log = opts.log ?? ((line: string) => console.log(`[bitcoin] ${line}`));
  const [host, portText] = opts.pool.split(':');
  const port = Number(portText || 3333);
  const user = opts.worker ? `${opts.address}.${opts.worker}` : opts.address;
  const enabled = Boolean(opts.address);

  let socket: Socket | null = null;
  let stopped = true;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = 2_000;
  let buffer = '';
  let nextId = 10;
  /** Counts connections. Work belongs to the connection it was issued on: the pool tags each one differently. */
  let session = 0;
  let authorized = false;
  let extranonce1 = '';
  let extranonce2Size = 0;
  let poolDifficulty = 1;
  let job: (StratumJob & { at: number; height: number; target: bigint }) | null = null;
  let counter = 0;
  let sharesSent = 0;
  let sharesAccepted = 0;
  const waiting = new Map<number, (ok: boolean, error: unknown) => void>();

  const send = (method: string, params: unknown[], id = nextId++) => {
    socket?.write(JSON.stringify({ id, method, params }) + '\n');
    return id;
  };

  function onMessage(m: any) {
    if (m.method === 'mining.notify') {
      const [jobId, prevHash, coinb1, coinb2, merkleBranch, version, nbits, ntime, clean] = m.params;
      // every block since 2012 states its height here; work is still good if a pool's layout hides it
      const height = heightFromCoinbase(coinb1) ?? 0;
      const fresh = !job || job.prevHash !== prevHash;
      job = { jobId, prevHash, coinb1, coinb2, merkleBranch, version, nbits, ntime, clean: Boolean(clean), at: Date.now(), height, target: targetFromBits(nbits) };
      if (fresh) log(`working on block ${height} · needs ${bitsNeeded(job.target)} zero bits`);
    } else if (m.method === 'mining.set_difficulty') {
      poolDifficulty = Number(m.params[0]) || 1;
    } else if (m.method === 'mining.set_extranonce') {
      extranonce1 = String(m.params[0]);
      extranonce2Size = Number(m.params[1]);
    } else if (m.id === 1 && Array.isArray(m.result)) {
      extranonce1 = String(m.result[1]);
      extranonce2Size = Number(m.result[2]);
    } else if (m.id === 2) {
      authorized = m.result === true;
      if (authorized) {
        backoff = 2_000;
        log(`connected to ${host}:${port} as ${opts.address.slice(0, 6)}…${opts.address.slice(-4)}`);
      } else {
        log(`the pool refused the payout address: ${JSON.stringify(m.error)}`);
      }
    } else if (typeof m.id === 'number' && waiting.has(m.id)) {
      waiting.get(m.id)!(m.result === true, m.error);
      waiting.delete(m.id);
    }
  }

  function open() {
    if (stopped || !enabled) return;
    buffer = '';
    authorized = false;
    job = null;
    session++;
    const s = connect({ host, port });
    socket = s;
    s.setKeepAlive(true, 30_000);
    s.setTimeout(10 * 60_000, () => s.destroy(new Error('silent for 10 minutes')));
    s.on('connect', () => {
      send('mining.subscribe', ['ingot/1'], 1);
      send('mining.authorize', [user, 'x'], 2);
      // ask to hear about shares from difficulty 1 up; a pool may set its own, higher floor
      send('mining.suggest_difficulty', [1], 3);
    });
    s.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 1_000_000) return s.destroy(new Error('oversized message'));
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        try {
          onMessage(JSON.parse(line));
        } catch {
          // a line we can't read is ignored; the pool's next job replaces whatever it was
        }
      }
    });
    s.on('error', (e) => log(`connection problem: ${e.message}`));
    s.on('close', () => {
      if (socket !== s) return;
      socket = null;
      authorized = false;
      for (const done of waiting.values()) done(false, 'disconnected');
      waiting.clear();
      if (stopped) return;
      retry = setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    });
  }

  /** A fresh header for one miner, or null while there is no usable job. */
  function work(): BitcoinWork | null {
    if (!authorized || !job || !extranonce2Size || Date.now() - job.at > JOB_MAX_AGE_MS) return null;
    // A counter, never reused on this connection, so no two challenges ever share a header.
    counter = (counter + 1) % 2 ** 32;
    const extranonce2 = counter.toString(16).padStart(8, '0').padStart(extranonce2Size * 2, '0').slice(-extranonce2Size * 2);
    return {
      header: bytesToHex(headerPrefix(job, extranonce1, extranonce2)),
      height: job.height,
      needBits: bitsNeeded(job.target),
      job: { id: job.jobId, extranonce2, ntime: job.ntime, prev: job.prevHash, session },
    };
  }

  /** Send a share to the pool. Resolves true if the pool accepted it. */
  function submit(w: BitcoinWork['job'], nonce: number): Promise<boolean> {
    if (!socket || !authorized || w.session !== session) return Promise.resolve(false);
    sharesSent++;
    return new Promise((resolve) => {
      const id = send('mining.submit', [user, w.id, w.extranonce2, w.ntime, (nonce >>> 0).toString(16).padStart(8, '0')]);
      const timer = setTimeout(() => (waiting.delete(id), resolve(false)), 20_000);
      waiting.set(id, (ok) => {
        clearTimeout(timer);
        if (ok) sharesAccepted++;
        resolve(ok);
      });
    });
  }

  function status(): BitcoinStatus {
    const live = authorized && job && Date.now() - job.at <= JOB_MAX_AGE_MS ? job : null;
    const difficulty = live ? difficultyOf(live.target) : null;
    return {
      enabled,
      connected: Boolean(live),
      pool: `${host}:${port}`,
      address: opts.address,
      height: live?.height ?? null,
      previousBlock: live ? displayPrevHash(live) : null,
      needBits: live ? bitsNeeded(live.target) : null,
      difficulty,
      networkHashrate: difficulty ? networkHashrate(difficulty) : null,
      rewardBtc: live ? subsidyBtc(live.height) : null,
      poolDifficulty,
      sharesSent,
      sharesAccepted,
    };
  }

  return {
    enabled,
    start() {
      if (!enabled || !stopped) return;
      stopped = false;
      open();
    },
    stop() {
      stopped = true;
      clearTimeout(retry);
      socket?.destroy();
      socket = null;
      authorized = false;
      for (const done of waiting.values()) done(false, 'stopped');
      waiting.clear();
    },
    work,
    submit,
    status,
    /** True once Bitcoin has moved to a new block, or the pool connection was replaced: the work can no longer win. */
    stale: (w: BitcoinWork['job']) => w.session !== session || (job !== null && job.prevHash !== w.prev),
    poolDifficulty: () => poolDifficulty,
  };
}

export type BitcoinFeed = ReturnType<typeof createBitcoinFeed>;
