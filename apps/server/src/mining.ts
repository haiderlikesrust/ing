// Browser mining pool. Each miner gets a challenge signed with ML-DSA-65 that
// commits to (launch, challenge id, random seed, payout address). The browser
// searches nonces until SHA-256d(prefix || nonce) has `bits` leading zero bits.
// A share is worth 2^bits hashes of expected work; each epoch's emission is
// split by work. Difficulty retargets per challenge so every device, from a
// phone to a GPU-backed bot, submits roughly one share every few seconds and
// is paid exactly for the hashing it did.

import { bytesToHex, randomBytes, sign, workPrefix, workHash, leadingZeroBits, workForBits, type SigningKey } from '../../../packages/pq/src/index.ts';
import { config } from './config.ts';
import type { Db } from './db.ts';

export interface ChallengePayload {
  challengeId: string;
  launchId: string;
  address: string;
  seed: string;
  bits: number;
  epoch: number;
  issuedAt: number;
  expiresAt: number;
}

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export class MiningError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createMining(db: Db, key: SigningKey) {
  const q = {
    launch: db.prepare("SELECT id, status, epoch FROM launches WHERE id = ?"),
    recentByIp: db.prepare('SELECT COUNT(*) AS n FROM challenges WHERE ip = ? AND issued_at > ?'),
    lastForMiner: db.prepare(
      'SELECT bits, issued_at, shares FROM challenges WHERE launch_id = ? AND address = ? ORDER BY issued_at DESC LIMIT 1',
    ),
    insertChallenge: db.prepare(
      'INSERT INTO challenges (id, launch_id, address, seed, bits, ip, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    challenge: db.prepare('SELECT * FROM challenges WHERE id = ?'),
    insertShare: db.prepare('INSERT OR IGNORE INTO shares (challenge_id, nonce, at) VALUES (?, ?, ?)'),
    bumpChallenge: db.prepare('UPDATE challenges SET shares = shares + 1 WHERE id = ?'),
    credit: db.prepare(`
      INSERT INTO work (launch_id, epoch, address, units, shares, last_at) VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT (launch_id, epoch, address) DO UPDATE SET units = units + excluded.units, shares = shares + 1, last_at = excluded.last_at`),
    minerEpoch: db.prepare('SELECT units, shares FROM work WHERE launch_id = ? AND epoch = ? AND address = ?'),
    epochTotal: db.prepare('SELECT COALESCE(SUM(units), 0) AS units FROM work WHERE launch_id = ? AND epoch = ?'),
    gc: db.prepare('DELETE FROM challenges WHERE expires_at < ?'),
    gcShares: db.prepare('DELETE FROM shares WHERE at < ?'),
  };

  /** Next difficulty from how fast the miner solved its previous challenge. */
  function nextBits(launchId: string, address: string): number {
    const prev = q.lastForMiner.get(launchId, address) as { bits: number; issued_at: number; shares: number } | undefined;
    if (!prev) return config.startBits;
    const elapsed = Math.max(1, (Date.now() - prev.issued_at) / 1000);
    if (prev.shares === 0) return Math.max(config.minBits, prev.bits - (elapsed > config.challengeTtl / 2 ? 2 : 1));
    const perShare = elapsed / prev.shares;
    // each bit doubles the work, so step by log2 of how far off target we are
    const step = Math.round(Math.log2(config.targetShareSeconds / perShare));
    return Math.min(config.maxBits, Math.max(config.minBits, prev.bits + Math.max(-3, Math.min(3, step))));
  }

  function issue(launchId: string, address: string, ip: string) {
    if (!SOLANA_ADDRESS.test(address)) throw new MiningError(400, 'Not a Solana address');
    const launch = q.launch.get(launchId) as { id: string; status: string; epoch: number } | undefined;
    if (!launch) throw new MiningError(404, 'Unknown launch');
    if (launch.status !== 'live') throw new MiningError(409, 'This launch is not mining yet');
    const { n } = q.recentByIp.get(ip, Date.now() - 60_000) as { n: number };
    if (n >= config.maxChallengesPerIpPerMinute) throw new MiningError(429, 'Too many challenges from this IP');

    const now = Date.now();
    const payload: ChallengePayload = {
      challengeId: bytesToHex(randomBytes(16)),
      launchId,
      address,
      seed: bytesToHex(randomBytes(32)),
      bits: nextBits(launchId, address),
      epoch: launch.epoch,
      issuedAt: now,
      expiresAt: now + config.challengeTtl * 1000,
    };
    q.insertChallenge.run(payload.challengeId, launchId, address, payload.seed, payload.bits, ip, now, payload.expiresAt);
    return sign(key, 'challenge', payload);
  }

  function submit(challengeId: string, nonce: number) {
    if (!Number.isSafeInteger(nonce) || nonce < 0) throw new MiningError(400, 'Bad nonce');
    const c = q.challenge.get(challengeId) as any;
    if (!c) throw new MiningError(404, 'Unknown or expired challenge');
    const now = Date.now();
    if (now > c.expires_at + 15_000) throw new MiningError(410, 'Challenge expired');

    const hash = workHash(workPrefix({ launchId: c.launch_id, challengeId, seed: c.seed, address: c.address }), nonce);
    if (leadingZeroBits(hash) < c.bits) throw new MiningError(422, 'Share does not meet difficulty');

    const launch = q.launch.get(c.launch_id) as { status: string; epoch: number };
    if (launch.status !== 'live') throw new MiningError(409, 'Launch paused');
    const fresh = q.insertShare.run(challengeId, nonce, now);
    if (fresh.changes === 0) throw new MiningError(409, 'Duplicate share');

    // Shares always land in the *current* epoch: a challenge that spans an
    // epoch boundary simply credits the new one.
    const units = workForBits(c.bits);
    q.credit.run(c.launch_id, launch.epoch, c.address, units, now);
    q.bumpChallenge.run(challengeId);

    const mine = q.minerEpoch.get(c.launch_id, launch.epoch, c.address) as { units: number; shares: number };
    const total = (q.epochTotal.get(c.launch_id, launch.epoch) as { units: number }).units;
    const elapsed = (now - c.issued_at) / 1000;
    const tooFast = elapsed / (c.shares + 1) < config.targetShareSeconds / 4 && c.shares >= 2;
    return {
      ok: true,
      hash: bytesToHex(hash),
      credited: units,
      epoch: launch.epoch,
      minerWork: mine.units,
      minerShares: mine.shares,
      epochWork: total,
      retarget: tooFast, // browser should fetch a harder challenge
    };
  }

  function gc() {
    q.gc.run(Date.now() - 60_000);
    q.gcShares.run(Date.now() - (config.challengeTtl + 120) * 1000);
  }

  return { issue, submit, gc };
}
