// Generates every Ingot key. Run once per deployment:  npm run keygen
//
//   secrets/oracle.json     ML-DSA-65 challenge key + ML-DSA-87 ledger key   (server host)
//   secrets/guardian.json   ML-DSA-87 guardian key                           (keeper host)
//   secrets/vault-kem.json  ML-KEM-1024 vault key, itself encrypted with a
//                           passphrase (scrypt + AES-256-GCM)                (keeper host)
//   config/public-keys.json all public keys + fingerprints                   (public, commit it)
//
// Refuses to overwrite existing keys.

import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { b64, fingerprint, generateKemKey, generateSigningKey } from '../packages/pq/src/index.ts';
import { wrapWithPassphrase } from '../packages/pq/src/passphrase.ts';

const root = resolve(import.meta.dirname, '..');
const secrets = resolve(root, process.env.SECRETS_DIR ?? 'secrets');
const files = ['oracle.json', 'guardian.json', 'vault-kem.json'].map((f) => resolve(secrets, f));
if (files.some(existsSync)) {
  console.error('Keys already exist in', secrets, '— refusing to overwrite. Move them away first if you really want new keys.');
  process.exit(1);
}

const passphrase = process.env.VAULT_PASSPHRASE;
if (!passphrase || passphrase.length < 16) {
  console.error('Set VAULT_PASSPHRASE (16+ characters) — it encrypts the ML-KEM vault key at rest.');
  process.exit(1);
}

const challenge = generateSigningKey('ML-DSA-65');
const ledger = generateSigningKey('ML-DSA-87');
const guardian = generateSigningKey('ML-DSA-87');
const kem = generateKemKey();

const dump = (k: { alg: string; publicKey: Uint8Array; secretKey: Uint8Array }) => ({
  alg: k.alg,
  publicKey: b64.enc(k.publicKey),
  secretKey: b64.enc(k.secretKey),
});
const pub = (alg: string, publicKey: Uint8Array) => ({ alg, publicKey: b64.enc(publicKey), fingerprint: fingerprint(publicKey) });

mkdirSync(secrets, { recursive: true });
mkdirSync(resolve(root, 'config'), { recursive: true });
const opts = { mode: 0o600 } as const;
writeFileSync(files[0], JSON.stringify({ challenge: dump(challenge), ledger: dump(ledger) }, null, 2), opts);
writeFileSync(files[1], JSON.stringify({ guardian: dump(guardian) }, null, 2), opts);
writeFileSync(
  files[2],
  JSON.stringify(
    { alg: 'ML-KEM-1024', publicKey: b64.enc(kem.publicKey), secretKey: wrapWithPassphrase(kem.secretKey, passphrase, 'vault-kem') },
    null,
    2,
  ),
  opts,
);
writeFileSync(
  resolve(root, 'config/public-keys.json'),
  JSON.stringify(
    {
      challenge: pub('ML-DSA-65', challenge.publicKey),
      ledger: pub('ML-DSA-87', ledger.publicKey),
      guardian: pub('ML-DSA-87', guardian.publicKey),
      vaultKem: pub('ML-KEM-1024', kem.publicKey),
    },
    null,
    2,
  ),
);
kem.secretKey.fill(0);

console.log('Keys written to', secrets);
console.log('  challenge  ML-DSA-65  ', fingerprint(challenge.publicKey));
console.log('  ledger     ML-DSA-87  ', fingerprint(ledger.publicKey));
console.log('  guardian   ML-DSA-87  ', fingerprint(guardian.publicKey));
console.log('  vault KEM  ML-KEM-1024', fingerprint(kem.publicKey));
console.log('Keep secrets/ off git. Put guardian.json + vault-kem.json only on the keeper host.');
