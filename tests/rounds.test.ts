// Payout rounds: 2% of the free vault per round split by work, nothing recorded for a round that pays nobody.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../apps/server/src/db.ts';
import { createLedger } from '../apps/server/src/ledger.ts';
import { createEpochs } from '../apps/server/src/epochs.ts';
import { generateSigningKey } from '../packages/pq/src/index.ts';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ingot-rounds-'));
  const db = openDb(join(dir, 'test.db'));
  const key = generateSigningKey('ML-DSA-87');
  const ledger = createLedger(db, key);
  const epochs = createEpochs(db, key, ledger);
  const cols = (db.prepare('PRAGMA table_info(launches)').all() as { name: string; notnull: number; dflt_value: unknown; type: string }[]);
  const row: Record<string, unknown> = {
    id: 'coin', name: 'Coin', symbol: 'COIN', status: 'live', epoch: 1, epoch_seconds: 60, emission_bps: 200,
    epoch_started: Date.now() - 61_000, vault_balance: '10000000000000', vault_address: 'vault', created_at: Date.now(),
  };
  for (const c of cols) if (!(c.name in row) && c.notnull && c.dflt_value === null) row[c.name] = /INT|REAL/i.test(c.type) ? 0 : '';
  const names = Object.keys(row);
  db.prepare(`INSERT INTO launches (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...(Object.values(row) as any[]));
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const launch = () => db.prepare("SELECT * FROM launches WHERE id = 'coin'").get() as any;
  const close = () => db.prepare("UPDATE launches SET epoch_started = ? WHERE id = 'coin'").run(Date.now() - 61_000);
  const work = (address: string, units: number) =>
    db.prepare('INSERT INTO work (launch_id, epoch, address, units, shares, last_at) VALUES (?, ?, ?, ?, 1, ?)').run('coin', launch().epoch, address, units, Date.now());
  return { db, epochs, count, launch, close, work, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('rounds: a round nobody mined moves on and records nothing', () => {
  const t = setup();
  t.epochs.tick();
  assert.equal(t.launch().epoch, 2);
  assert.equal(t.count('epochs'), 0);
  assert.equal(t.count('ledger'), 0);
  assert.equal(t.count('releases'), 0);
  t.done();
});

test('rounds: 2% of the free vault is split by work, and unpaid coins are not handed out twice', () => {
  const t = setup();
  t.work('alice', 3 * 2 ** 20);
  t.work('bob', 2 ** 20);
  t.epochs.tick();
  const first = t.db.prepare('SELECT address, amount FROM allocations WHERE epoch = 1 ORDER BY address').all() as { address: string; amount: string }[];
  assert.deepEqual(first.map((a) => [a.address, a.amount]), [['alice', '150000000000'], ['bob', '50000000000']]); // 2% of 10M coins, 3:1
  assert.equal(t.count('releases'), 1);
  assert.equal(t.count('ledger'), 2); // epoch + release.proposed

  // next round: the first one is still unpaid, so only the rest of the vault counts
  t.close();
  t.work('alice', 2 ** 20);
  t.epochs.tick();
  const second = t.db.prepare('SELECT amount FROM allocations WHERE epoch = 2').get() as { amount: string };
  assert.equal(second.amount, ((10_000_000_000_000n - 200_000_000_000n) * 200n / 10_000n).toString());
  t.done();
});

test('rounds: miners on an empty vault get nothing and leave no record', () => {
  const t = setup();
  t.db.prepare("UPDATE launches SET vault_balance = '0' WHERE id = 'coin'").run();
  t.work('alice', 2 ** 20);
  t.epochs.tick();
  assert.equal(t.launch().epoch, 2);
  assert.equal(t.count('allocations') + t.count('ledger') + t.count('releases') + t.count('epochs'), 0);
  t.done();
});
