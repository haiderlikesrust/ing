// Passphrase wrapping for key files at rest: scrypt (N=2^17) -> AES-256-GCM.
// Symmetric crypto with 256-bit keys keeps ~128-bit security against Grover.

import { scrypt } from '@noble/hashes/scrypt.js';
import { gcm } from '@noble/ciphers/aes.js';
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { b64 } from './index.ts';

export interface Wrapped {
  kdf: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
  nonce: string;
  box: string;
  aad: string;
}

export function wrapWithPassphrase(secret: Uint8Array, passphrase: string, aad: string): Wrapped {
  const salt = randomBytes(16);
  const N = 2 ** 17, r = 8, p = 1;
  const key = scrypt(utf8ToBytes(passphrase), salt, { N, r, p, dkLen: 32 });
  const nonce = randomBytes(12);
  const box = gcm(key, nonce, utf8ToBytes(aad)).encrypt(secret);
  key.fill(0);
  return { kdf: 'scrypt', N, r, p, salt: b64.enc(salt), nonce: b64.enc(nonce), box: b64.enc(box), aad };
}

export function unwrapWithPassphrase(w: Wrapped, passphrase: string): Uint8Array {
  const key = scrypt(utf8ToBytes(passphrase), b64.dec(w.salt), { N: w.N, r: w.r, p: w.p, dkLen: 32 });
  try {
    return gcm(key, b64.dec(w.nonce), utf8ToBytes(w.aad)).decrypt(b64.dec(w.box));
  } finally {
    key.fill(0);
  }
}
