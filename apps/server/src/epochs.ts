// Epoch settlement. When an epoch (a payout round, one minute by default) ends,
// a fixed share of the vault's free balance is split across miners by work done.
// A round that pays nobody (no miners, or an empty vault) leaves no record at
// all: rounds are short, and an idle coin must not grow the ledger. Allocations become leaves of a
// SHA3-256 Merkle tree; the root goes on the signed ledger and into a vault
// release proposal signed by the oracle (ML-DSA-87). The keeper will not move a
// single token until it has recomputed that root itself and co-signed.

import { bytesToHex, canonical, merkleLeaf, merkleProof, merkleRoot, randomBytes, sign, type SigningKey } from '../../../packages/pq/src/index.ts';
import type { Db } from './db.ts';
import type { createLedger } from './ledger.ts';

export interface ReleasePayload {
  releaseId: string;
  launchId: string;
  mint: string | null;
  epoch: number;
  vault: string | null;
  merkleRoot: string;
  total: string;
  recipients: number;
  createdAt: number;
}

export const allocationLeaf = (a: { launchId: string; epoch: number; address: string; amount: string }) =>
  merkleLeaf(canonical({ launchId: a.launchId, epoch: a.epoch, address: a.address, amount: a.amount }));

const WORK_QUANTUM = 2 ** 14; // every share is a multiple of 2^minBits hashes

export function createEpochs(db: Db, key: SigningKey, ledger: ReturnType<typeof createLedger>) {
  const q = {
    due: db.prepare("SELECT * FROM launches WHERE status = 'live' AND epoch_started + epoch_seconds * 1000 <= ?"),
    work: db.prepare('SELECT address, units FROM work WHERE launch_id = ? AND epoch = ? ORDER BY address'),
    unpaid: db.prepare('SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS n FROM allocations WHERE launch_id = ? AND paid_tx IS NULL'),
    insertAlloc: db.prepare('INSERT INTO allocations (launch_id, epoch, address, amount, work, leaf_index) VALUES (?, ?, ?, ?, ?, ?)'),
    insertEpoch: db.prepare(
      'INSERT INTO epochs (launch_id, epoch, started_at, closed_at, total_work, reward, merkle_root, miners) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    advance: db.prepare('UPDATE launches SET epoch = epoch + 1, epoch_started = ? WHERE id = ?'),
    insertRelease: db.prepare("INSERT INTO releases (id, launch_id, epoch, payload, oracle_sig, status) VALUES (?, ?, ?, ?, ?, 'proposed')"),
    allocs: db.prepare('SELECT * FROM allocations WHERE launch_id = ? AND epoch = ? ORDER BY leaf_index'),
  };

  function settle(launch: any, now: number) {
    const rows = q.work.all(launch.id, launch.epoch) as { address: string; units: number }[];
    const weights = rows.map((r) => BigInt(Math.round(r.units / WORK_QUANTUM)));
    const totalWeight = weights.reduce((a, b) => a + b, 0n);
    const unpaid = BigInt((q.unpaid.get(launch.id) as { n: number | bigint }).n);
    const free = BigInt(launch.vault_balance) - unpaid;
    const reward = free > 0n && totalWeight > 0n ? (free * BigInt(launch.emission_bps)) / 10_000n : 0n;

    const allocations = rows
      .map((r, i) => ({ address: r.address, work: r.units, amount: totalWeight > 0n ? (reward * weights[i]) / totalWeight : 0n }))
      .filter((a) => a.amount > 0n);
    const distributed = allocations.reduce((s, a) => s + a.amount, 0n);
    const leaves = allocations.map((a) => allocationLeaf({ launchId: launch.id, epoch: launch.epoch, address: a.address, amount: a.amount.toString() }));
    const root = merkleRoot(leaves);
    const totalWork = rows.reduce((s, r) => s + r.units, 0);

    if (allocations.length === 0) {
      q.advance.run(now, launch.id);
      return;
    }

    db.exec('BEGIN');
    try {
      allocations.forEach((a, i) => q.insertAlloc.run(launch.id, launch.epoch, a.address, a.amount.toString(), a.work, i));
      q.insertEpoch.run(launch.id, launch.epoch, launch.epoch_started, now, totalWork, distributed.toString(), root, rows.length);
      q.advance.run(now, launch.id);
      ledger.append('epoch', {
        launchId: launch.id,
        epoch: launch.epoch,
        totalWork,
        miners: rows.length,
        reward: distributed.toString(),
        recipients: allocations.length,
        merkleRoot: root,
      });
      {
        const payload: ReleasePayload = {
          releaseId: bytesToHex(randomBytes(16)),
          launchId: launch.id,
          mint: launch.mint,
          epoch: launch.epoch,
          vault: launch.vault_address,
          merkleRoot: root,
          total: distributed.toString(),
          recipients: allocations.length,
          createdAt: now,
        };
        const signed = sign(key, 'release', payload);
        q.insertRelease.run(payload.releaseId, launch.id, launch.epoch, canonical(payload), JSON.stringify(signed));
        ledger.append('release.proposed', { ...payload, oracle: signed.signer });
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  function tick() {
    const now = Date.now();
    for (const launch of q.due.all(now)) settle(launch, now);
  }

  /** Merkle proof for one miner's allocation in one epoch. */
  function proof(launchId: string, epoch: number, address: string) {
    const all = q.allocs.all(launchId, epoch) as any[];
    const idx = all.findIndex((a) => a.address === address);
    if (idx < 0) return null;
    const leaves = all.map((a) => allocationLeaf({ launchId, epoch, address: a.address, amount: a.amount }));
    return { leafIndex: idx, amount: all[idx].amount, proof: merkleProof(leaves, idx), root: merkleRoot(leaves), paidTx: all[idx].paid_tx };
  }

  return { tick, proof };
}
