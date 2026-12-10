// Pairs: how a launch's stored quote mint is read back, and how fees are worded.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WBTC_MINT, SOL_MINT, feePercent, isSolMint, quoteOf } from '../packages/coin/src/quotes.ts';

test('a stored quote mint maps to its pair', () => {
  assert.deepEqual(quoteOf(SOL_MINT), { key: 'sol', mint: SOL_MINT, symbol: 'SOL', decimals: 9 });
  // pump.fun stores the zero key on a SOL curve
  assert.equal(quoteOf('11111111111111111111111111111111').key, 'sol');
  assert.deepEqual(quoteOf(DEFAULT_WBTC_MINT), { key: 'wbtc', mint: DEFAULT_WBTC_MINT, symbol: 'WBTC', decimals: 8 });
  // launches made before pairs existed always carry the WBTC mint
  assert.equal(quoteOf(undefined).key, 'wbtc');
  assert.equal(isSolMint(DEFAULT_WBTC_MINT), false);
});

test('fees read as plain percentages', () => {
  assert.equal(feePercent(100), '1%');
  assert.equal(feePercent(30), '0.3%');
  assert.equal(feePercent(5), '0.05%');
  assert.equal(feePercent(125), '1.25%');
});
