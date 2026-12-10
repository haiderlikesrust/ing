// Keeper key custody. Every Solana secret key the keeper touches (gas wallet,
// fee wallets, vaults) exists on disk only as an ML-KEM-1024 sealed box. The
// ML-KEM secret is itself passphrase-wrapped. Secrets are unsealed for the one
// transaction that needs them and wiped right after.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { b64, seal, unseal, sha3Hex, type SealedBox, type SigningKey } from '../../../packages/pq/src/index.ts';
import { unwrapWithPassphrase } from '../../../packages/pq/src/passphrase.ts';
import { config } from './config.ts';

export interface Custody {
  guardian: SigningKey;
  kemPublicKey: Uint8Array;
  /** Run `fn` with the keypair, then wipe it. */
  withKey<T>(sealed: SealedBox, fn: (kp: Keypair) => Promise<T>): Promise<T>;
  sealNew(aad: string): { keypair: Keypair; sealed: SealedBox; sealedHash: string };
}

/** A key file from secrets/, or the same JSON base64-encoded in an environment variable (how a container gets it). */
function readKeyFile(name: string, envName: string) {
  const inline = process.env[envName];
  if (inline) {
    try {
      return JSON.parse(Buffer.from(inline, 'base64').toString('utf8'));
    } catch {
      throw new Error(`${envName} is not base64-encoded JSON`);
    }
  }
  return JSON.parse(readFileSync(resolve(config.secretsDir, name), 'utf8'));
}

export function unlock(): Custody {
  const passphrase = process.env.VAULT_PASSPHRASE;
  if (!passphrase) throw new Error('VAULT_PASSPHRASE is not set');
  const kemFile = readKeyFile('vault-kem.json', 'VAULT_KEM_B64');
  const kemSecret = unwrapWithPassphrase(kemFile.secretKey, passphrase);
  const kemPublicKey = b64.dec(kemFile.publicKey);
  const g = readKeyFile('guardian.json', 'GUARDIAN_KEYS_B64').guardian;
  const guardian: SigningKey = { alg: g.alg, publicKey: b64.dec(g.publicKey), secretKey: b64.dec(g.secretKey) };

  process.on('exit', () => kemSecret.fill(0));

  return {
    guardian,
    kemPublicKey,
    async withKey(sealed, fn) {
      const secret = unseal(kemSecret, sealed);
      const kp = Keypair.fromSecretKey(secret);
      try {
        return await fn(kp);
      } finally {
        secret.fill(0);
        // web3.js hands out copies of the secret; wipe its internal one too
        (kp as any)._keypair?.secretKey?.fill?.(0);
      }
    },
    sealNew(aad) {
      const keypair = Keypair.generate();
      const sealed = seal(kemPublicKey, keypair.secretKey, aad);
      return { keypair, sealed, sealedHash: sha3Hex(JSON.stringify(sealed)) };
    },
  };
}

// ---------------------------------------------------------------- local vault store

export interface VaultRecord {
  address: string;
  sealed: SealedBox;
  sealedHash: string;
  createdAt: number;
}
interface VaultFile {
  current: VaultRecord | null;
  retired: (VaultRecord & { retiredAt: number; sweepTx: string | null })[];
}

const vaultPath = (launchId: string) => resolve(config.secretsDir, 'vaults', `${launchId}.json`);

export function readVaults(launchId: string): VaultFile {
  const p = vaultPath(launchId);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : { current: null, retired: [] };
}

export function writeVaults(launchId: string, v: VaultFile) {
  mkdirSync(resolve(config.secretsDir, 'vaults'), { recursive: true });
  writeFileSync(vaultPath(launchId), JSON.stringify(v, null, 2), { mode: 0o600 });
}

/** The gas wallet pays network fees. Created and sealed on first run. */
export function gasWallet(custody: Custody): { address: string; sealed: SealedBox } {
  const p = resolve(config.secretsDir, 'gas-wallet.sealed.json');
  if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'));
  const { keypair, sealed } = custody.sealNew('gas-wallet');
  const rec = { address: keypair.publicKey.toBase58(), sealed };
  keypair.secretKey.fill(0);
  writeFileSync(p, JSON.stringify(rec, null, 2), { mode: 0o600 });
  return rec;
}
