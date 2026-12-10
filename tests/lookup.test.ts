// Planning our own lookup table: what to create and what to add.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXTEND_BATCH, TABLE_CAPACITY, planTable, tableRentLamports } from '../packages/coin/src/lookup.ts';

const addrs = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `addr${from + i}`);

test('lookup table: no table yet means create it and add everything in batches', () => {
  const p = planTable(addrs(45), null);
  assert.equal(p.create, true);
  assert.deepEqual(p.batches.map((b) => b.length), [EXTEND_BATCH, EXTEND_BATCH, 5]);
  assert.deepEqual(p.batches.flat(), addrs(45));
});

test('lookup table: a complete table needs nothing, a partial one only what is missing', () => {
  assert.deepEqual(planTable(addrs(22), addrs(30)), { create: false, batches: [] });
  const p = planTable(addrs(25), addrs(22));
  assert.equal(p.create, false);
  assert.deepEqual(p.batches, [['addr22', 'addr23', 'addr24']]);
  // the same address asked for twice is added once
  assert.deepEqual(planTable(['a', 'a', 'b'], ['b']).batches, [['a']]);
});

test('lookup table: a table we cannot extend, or a full one, is replaced by a new complete table', () => {
  const locked = planTable(addrs(25), addrs(22), false);
  assert.equal(locked.create, true);
  assert.equal(locked.batches.flat().length, 25);
  // someone else's table that already has everything is fine as it is
  assert.deepEqual(planTable(addrs(10), addrs(22), false), { create: false, batches: [] });

  const full = planTable([...addrs(10), 'new'], addrs(TABLE_CAPACITY));
  assert.equal(full.create, true);
  assert.equal(full.batches.flat().length, 11);
  assert.throws(() => planTable(addrs(TABLE_CAPACITY + 1), null), /256/);
});

test('lookup table: rent for a table of 30 addresses is about 0.008 SOL', () => {
  assert.equal(tableRentLamports(30), 7_962_240);
});
