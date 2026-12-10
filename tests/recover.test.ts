// scripts/recover.ts against throwaway keys in a temporary folder: it must find every sealed key,
// open each with the vault key, print the right private key, and refuse a wrong passphrase.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { b64, generateKemKey, generateSigningKey, seal } from '../packages/pq/src/index.ts';
import { wrapWithPassphrase } from '../packages/pq/src/passphrase.ts';

const root = resolve(import.meta.dirname, '..');
const PASSPHRASE = 'throwaway-passphrase-for-tests';

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes: Uint8Array) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  return out;
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ingot-recover-'));
  const kem = generateKemKey();
  const guardian = generateSigningKey('ML-DSA-87');
  writeFileSync(join(dir, 'vault-kem.json'), JSON.stringify({ publicKey: b64.enc(kem.publicKey), secretKey: wrapWithPassphrase(kem.secretKey, PASSPHRASE, 'vault-kem') }));
  writeFileSync(join(dir, 'guardian.json'), JSON.stringify({ guardian: { alg: guardian.alg, publicKey: b64.enc(guardian.publicKey), secretKey: b64.enc(guardian.secretKey) } }));

  const make = (aad: string) => {
    const keypair = Keypair.generate();
    return { address: keypair.publicKey.toBase58(), privateKey: base58(keypair.secretKey), sealed: seal(kem.publicKey, keypair.secretKey, aad) };
  };
  const gas = make('gas-wallet');
  const vault = make('vault:abc:1');
  const retired = make('vault:abc:0');
  const fee = make('fee-wallet:mint');

  // What a copy of the keeper's volume looks like.
  writeFileSync(join(dir, 'gas-wallet.sealed.json'), JSON.stringify({ address: gas.address, sealed: gas.sealed }));
  mkdirSync(join(dir, 'vaults'));
  writeFileSync(
    join(dir, 'vaults', 'abc.json'),
    JSON.stringify({
      current: { address: vault.address, sealed: vault.sealed, sealedHash: 'x', createdAt: 2 },
      retired: [{ address: retired.address, sealed: retired.sealed, sealedHash: 'y', createdAt: 1, retiredAt: 2, sweepTx: null }],
    }),
  );
  // What `recover backup` saved earlier from the server: the fee wallet, with the coin's name.
  writeFileSync(
    join(dir, 'recovery-bundle.json'),
    JSON.stringify({ wallets: [{ role: 'fee', address: fee.address, launchId: 'abc', symbol: 'TEST', name: 'Test', mint: null, current: true, at: 1, sealed: fee.sealed }] }),
  );
  return { dir, gas, vault, retired, fee };
}

function run(dir: string, args: string[], passphrase: string | null = PASSPHRASE) {
  const env: Record<string, string | undefined> = { ...process.env, SECRETS_DIR: dir, RECOVERY_SERVER: '', NODE_NO_WARNINGS: '1' };
  if (passphrase === null) delete env.VAULT_PASSPHRASE;
  else env.VAULT_PASSPHRASE = passphrase;
  const r = spawnSync(process.execPath, ['scripts/recover.ts', ...args], { cwd: root, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('recover: finds every wallet, opens each one, exports the right private key', () => {
  const f = fixture();
  try {
    const list = run(f.dir, ['list']);
    assert.equal(list.code, 0, list.err);
    for (const w of [f.gas, f.vault, f.retired, f.fee]) assert.match(list.out, new RegExp(`${w.address}\\s+opens`));
    assert.match(list.out, /TEST · fee wallet/);
    assert.match(list.out, /retired vault/);
    assert.match(list.out, /4 wallets\. Every one opens/);
    assert.ok(!list.out.includes(f.vault.privateKey), 'list must not print private keys');

    const refused = run(f.dir, ['export', f.vault.address]);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /add --yes/);
    assert.ok(!refused.out.includes(f.vault.privateKey));

    const one = run(f.dir, ['export', f.vault.address, '--yes']);
    assert.equal(one.code, 0, one.err);
    assert.ok(one.out.includes(f.vault.privateKey));
    assert.ok(!one.out.includes(f.gas.privateKey), 'only the wallet asked for');

    const outFile = join(f.dir, 'keys.json');
    const all = run(f.dir, ['export', '--all', '--yes', '--out', outFile]);
    assert.equal(all.code, 0, all.err);
    const rows = JSON.parse(readFileSync(outFile, 'utf8'));
    assert.deepEqual(
      new Map(rows.map((r: any) => [r.address, r.privateKey])),
      new Map([f.gas, f.vault, f.retired, f.fee].map((w) => [w.address, w.privateKey])),
    );
    assert.ok(!all.out.includes(f.gas.privateKey), 'with --out, keys go to the file only');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('recover: backup gathers everything into one bundle that works by itself', () => {
  const f = fixture();
  try {
    const backup = run(f.dir, ['backup']);
    assert.equal(backup.code, 0, backup.err);
    // Remove the keeper's files: the bundle alone must be enough.
    rmSync(join(f.dir, 'vaults'), { recursive: true });
    rmSync(join(f.dir, 'gas-wallet.sealed.json'));
    const list = run(f.dir, ['list']);
    assert.equal(list.code, 0, list.err);
    assert.match(list.out, /4 wallets\. Every one opens/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('recover: a wrong passphrase or a swapped key opens nothing', () => {
  const f = fixture();
  try {
    const wrong = run(f.dir, ['export', f.vault.address, '--yes'], 'not-the-passphrase');
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /passphrase does not open/);
    assert.ok(!wrong.out.includes(f.vault.privateKey));

    const missing = run(f.dir, ['export', f.vault.address, '--yes'], null);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /VAULT_PASSPHRASE is not set/);

    // A box that holds a different wallet than its record claims is reported, not exported.
    const file = join(f.dir, 'vaults', 'abc.json');
    const v = JSON.parse(readFileSync(file, 'utf8'));
    v.current.sealed = v.retired[0].sealed;
    writeFileSync(file, JSON.stringify(v));
    const list = run(f.dir, ['list']);
    assert.equal(list.code, 1);
    assert.match(list.out, new RegExp(`${f.vault.address}\\s+DOES NOT OPEN`));
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
