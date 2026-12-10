import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generateSigningKey, sign, verify, generateKemKey, seal, unseal, utf8ToBytes,
  merkleLeaf, merkleRoot, merkleProof, merkleVerify, workPrefix, workHash, leadingZeroBits,
} from '../packages/pq/src/index.ts';
import { wrapWithPassphrase, unwrapWithPassphrase } from '../packages/pq/src/passphrase.ts';
import { verifyChain } from '../apps/server/src/ledger.ts';
import { openDb } from '../apps/server/src/db.ts';
import { createLedger } from '../apps/server/src/ledger.ts';

test('ML-DSA-65 and ML-DSA-87 sign/verify with domain separation', () => {
  for (const alg of ['ML-DSA-65', 'ML-DSA-87'] as const) {
    const k = generateSigningKey(alg);
    const s = sign(k, 'challenge', { a: 1, b: 'x' });
    assert.equal(verify(k.publicKey, 'challenge', s), true);
    assert.equal(verify(k.publicKey, 'ledger', s), false, 'other domain must fail');
    assert.equal(verify(k.publicKey, 'challenge', { ...s, payload: { a: 2, b: 'x' } }), false, 'tampered payload must fail');
    assert.equal(verify(generateSigningKey(alg).publicKey, 'challenge', s), false, 'other key must fail');
  }
});

test('ML-KEM-1024 seal/unseal, key reusable across unseals, AAD bound', () => {
  const kem = generateKemKey();
  const secret = utf8ToBytes('vault secret key bytes');
  const a = seal(kem.publicKey, secret, 'vault:one');
  const b = seal(kem.publicKey, secret, 'vault:two');
  assert.deepEqual(unseal(kem.secretKey, a), secret);
  assert.deepEqual(unseal(kem.secretKey, b), secret, 'secret key still usable after a decapsulation');
  assert.throws(() => unseal(kem.secretKey, { ...a, aad: 'vault:two' }));
  assert.throws(() => unseal(generateKemKey().secretKey, a));
});

test('passphrase wrap round-trips and rejects a wrong passphrase', () => {
  const secret = utf8ToBytes('kem secret');
  const w = wrapWithPassphrase(secret, 'correct horse battery staple', 'vault-kem');
  assert.deepEqual(unwrapWithPassphrase(w, 'correct horse battery staple'), secret);
  assert.throws(() => unwrapWithPassphrase(w, 'wrong passphrase!!'));
});

test('SHA3 Merkle proofs verify for every leaf, fail when tampered', () => {
  for (const n of [1, 2, 3, 7, 16]) {
    const leaves = Array.from({ length: n }, (_, i) => merkleLeaf(`leaf-${i}`));
    const root = merkleRoot(leaves);
    for (let i = 0; i < n; i++) assert.equal(merkleVerify(leaves[i], merkleProof(leaves, i), root), true, `n=${n} i=${i}`);
    assert.equal(merkleVerify(merkleLeaf('forged'), merkleProof(leaves, 0), root), n === 0);
  }
});

test('proof of work: a found nonce meets difficulty and is bound to the address', () => {
  const c = { launchId: 'x', challengeId: 'c', seed: 's', address: 'So11111111111111111111111111111111111111112' };
  const prefix = workPrefix(c);
  let nonce = 0;
  while (leadingZeroBits(workHash(prefix, nonce)) < 10) nonce++;
  assert.ok(leadingZeroBits(workHash(prefix, nonce)) >= 10);
  const other = workPrefix({ ...c, address: 'Vote111111111111111111111111111111111111111' });
  // the same nonce is (overwhelmingly) not a share for someone else
  assert.notDeepEqual(workHash(other, nonce), workHash(prefix, nonce));
});

test('ledger hash chain + ML-DSA-87 signatures verify, tampering is caught', () => {
  const db = openDb(join(tmpdir(), `pf-test-${Date.now()}.db`));
  const key = generateSigningKey('ML-DSA-87');
  const ledger = createLedger(db, key);
  ledger.append('buyback', { quoteIn: '100', tokensOut: '5000' });
  ledger.append('epoch', { epoch: 0, reward: '50' });
  ledger.append('release.paid', { txs: ['abc'] });
  const entries = ledger.list(0);
  assert.equal(verifyChain(entries, key.publicKey).ok, true);
  const tampered = entries.map((e, i) => (i === 1 ? { ...e, body: { epoch: 0, reward: '5000000' } } : e));
  assert.equal(verifyChain(tampered, key.publicKey).ok, false);
});
