// Ingot post-quantum core.
//
// Everything that Ingot itself controls is authenticated or encrypted with
// NIST post-quantum primitives:
//   - ML-DSA-65  (FIPS 204)  signs mining challenges handed to browsers
//   - ML-DSA-87  (FIPS 204)  signs ledger checkpoints and vault release approvals
//   - ML-KEM-1024 (FIPS 203) seals vault keys at rest (KEM + AES-256-GCM)
//   - SHA3-256   (FIPS 202)  hash chain, Merkle trees, fingerprints
// The proof-of-work itself is double SHA-256 (the Bitcoin construction); Grover
// gives a quantum miner at most a quadratic speed-up, which difficulty absorbs.

import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { gcm } from '@noble/ciphers/aes.js';
import { randomBytes, bytesToHex, hexToBytes, utf8ToBytes, concatBytes } from '@noble/hashes/utils.js';

export { bytesToHex, hexToBytes, utf8ToBytes, concatBytes, randomBytes };

// ---------------------------------------------------------------- encoding

/** Deterministic JSON: object keys sorted, no whitespace. What gets signed. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonical(obj[k]))
      .join(',') +
    '}'
  );
}

export const b64 = {
  enc(bytes: Uint8Array): string {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  },
  dec(text: string): Uint8Array {
    const s = atob(text);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  },
};

export function sha3Hex(data: Uint8Array | string): string {
  return bytesToHex(sha3_256(typeof data === 'string' ? utf8ToBytes(data) : data));
}

/** Short human-checkable fingerprint of a public key. */
export function fingerprint(publicKey: Uint8Array): string {
  return sha3Hex(publicKey).slice(0, 16).match(/.{4}/g)!.join('-');
}

// ---------------------------------------------------------------- signatures

export type SigAlg = 'ML-DSA-65' | 'ML-DSA-87';
const DSA = { 'ML-DSA-65': ml_dsa65, 'ML-DSA-87': ml_dsa87 } as const;

export interface SigningKey {
  alg: SigAlg;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export function generateSigningKey(alg: SigAlg, seed: Uint8Array = randomBytes(32)): SigningKey {
  const { publicKey, secretKey } = DSA[alg].keygen(seed);
  return { alg, publicKey, secretKey };
}

/** Domain separation so a signature for one purpose can never be replayed as another. */
function framed(domain: string, payload: unknown): Uint8Array {
  return utf8ToBytes(`INGOT/v1/${domain}\n${canonical(payload)}`);
}

export interface Signed<T> {
  payload: T;
  alg: SigAlg;
  signer: string; // fingerprint of the signing public key
  sig: string; // base64
}

export function sign<T>(key: SigningKey, domain: string, payload: T): Signed<T> {
  const sig = DSA[key.alg].sign(framed(domain, payload), key.secretKey);
  return { payload, alg: key.alg, signer: fingerprint(key.publicKey), sig: b64.enc(sig) };
}

export function verify<T>(publicKey: Uint8Array, domain: string, signed: Signed<T>): boolean {
  if (signed.signer !== fingerprint(publicKey)) return false;
  try {
    return DSA[signed.alg].verify(b64.dec(signed.sig), framed(domain, signed.payload), publicKey);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- sealing (ML-KEM-1024 + AES-256-GCM)

// Never change this string. Every sealed wallet key is encrypted under a key derived from it, so a
// different value makes every existing vault, fee wallet and gas wallet impossible to open.
const SEAL_KEY_DOMAIN = utf8ToBytes('INGOT/v1/seal-key');

export interface SealedBox {
  kem: 'ML-KEM-1024';
  aead: 'AES-256-GCM';
  recipient: string; // fingerprint of the ML-KEM public key
  ct: string; // KEM ciphertext, base64
  nonce: string; // base64
  box: string; // AEAD ciphertext, base64
  aad: string;
}

export function generateKemKey(seed: Uint8Array = randomBytes(64)) {
  return ml_kem1024.keygen(seed);
}

export function seal(recipientPublicKey: Uint8Array, plaintext: Uint8Array, aad: string): SealedBox {
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(recipientPublicKey);
  const key = sha3_256(concatBytes(SEAL_KEY_DOMAIN, sharedSecret));
  const nonce = randomBytes(12);
  const box = gcm(key, nonce, utf8ToBytes(aad)).encrypt(plaintext);
  key.fill(0);
  sharedSecret.fill(0);
  return {
    kem: 'ML-KEM-1024',
    aead: 'AES-256-GCM',
    recipient: fingerprint(recipientPublicKey),
    ct: b64.enc(cipherText),
    nonce: b64.enc(nonce),
    box: b64.enc(box),
    aad,
  };
}

/** Caller must zero the returned bytes when done with them. */
export function unseal(recipientSecretKey: Uint8Array, sealed: SealedBox): Uint8Array {
  const sharedSecret = ml_kem1024.decapsulate(b64.dec(sealed.ct), recipientSecretKey);
  const key = sha3_256(concatBytes(SEAL_KEY_DOMAIN, sharedSecret));
  try {
    return gcm(key, b64.dec(sealed.nonce), utf8ToBytes(sealed.aad)).decrypt(b64.dec(sealed.box));
  } finally {
    key.fill(0);
    sharedSecret.fill(0);
  }
}

// ---------------------------------------------------------------- Merkle tree (SHA3-256)

const LEAF = utf8ToBytes('\x00');
const NODE = utf8ToBytes('\x01');

export function merkleLeaf(data: string): Uint8Array {
  return sha3_256(concatBytes(LEAF, utf8ToBytes(data)));
}

function parent(a: Uint8Array, b: Uint8Array): Uint8Array {
  // sorted pair: proofs don't need left/right flags
  const [x, y] = bytesToHex(a) < bytesToHex(b) ? [a, b] : [b, a];
  return sha3_256(concatBytes(NODE, x, y));
}

export function merkleRoot(leaves: Uint8Array[]): string {
  if (leaves.length === 0) return sha3Hex('');
  let level = leaves;
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? parent(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return bytesToHex(level[0]);
}

export function merkleProof(leaves: Uint8Array[], index: number): string[] {
  const proof: string[] = [];
  let level = leaves;
  let i = index;
  while (level.length > 1) {
    const sib = i % 2 === 0 ? i + 1 : i - 1;
    if (sib < level.length) proof.push(bytesToHex(level[sib]));
    const next: Uint8Array[] = [];
    for (let j = 0; j < level.length; j += 2) next.push(j + 1 < level.length ? parent(level[j], level[j + 1]) : level[j]);
    level = next;
    i = Math.floor(i / 2);
  }
  return proof;
}

export function merkleVerify(leaf: Uint8Array, proof: string[], root: string): boolean {
  let acc = leaf;
  for (const p of proof) acc = parent(acc, hexToBytes(p));
  return bytesToHex(acc) === root;
}

// ---------------------------------------------------------------- proof of work (SHA-256d)

/** 32-byte commitment to everything a share is bound to. The payout address is
 *  inside it, so a share can never be re-credited to someone else. */
export function workPrefix(c: { launchId: string; challengeId: string; seed: string; address: string }): Uint8Array {
  return sha3_256(utf8ToBytes(`INGOT/v1/work\n${c.launchId}\n${c.challengeId}\n${c.seed}\n${c.address}`));
}

export function workHash(prefix: Uint8Array, nonce: number): Uint8Array {
  const msg = new Uint8Array(40);
  msg.set(prefix, 0);
  const dv = new DataView(msg.buffer);
  dv.setUint32(32, nonce >>> 0, true);
  dv.setUint32(36, Math.floor(nonce / 0x100000000) >>> 0, true);
  return sha256(sha256(msg));
}

export function leadingZeroBits(h: Uint8Array): number {
  let bits = 0;
  for (const byte of h) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

/** Expected hashes for a share at this difficulty. */
export const workForBits = (bits: number) => 2 ** bits;
