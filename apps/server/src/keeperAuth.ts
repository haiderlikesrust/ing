// The keeper talks to the server over an API where every request is signed
// with the guardian's ML-DSA-87 key: method, path, a SHA3 hash of the body, a
// timestamp and a single-use nonce. Stolen TLS sessions or a future quantum
// break of the transport's key exchange still can't forge a keeper request.

import { b64, sha3Hex, verify, type Signed } from '../../../packages/pq/src/index.ts';
import type { Db } from './db.ts';

export interface KeeperAuthPayload {
  method: string;
  path: string;
  bodyHash: string;
  ts: number;
  nonce: string;
}

export function createKeeperAuth(db: Db, guardianPublicKey: Uint8Array) {
  const seen = db.prepare('INSERT OR IGNORE INTO keeper_nonces (nonce, at) VALUES (?, ?)');
  const gc = db.prepare('DELETE FROM keeper_nonces WHERE at < ?');

  return function check(method: string, path: string, body: string, header: string | undefined): boolean {
    if (!header) return false;
    let signed: Signed<KeeperAuthPayload>;
    try {
      signed = JSON.parse(new TextDecoder().decode(b64.dec(header)));
    } catch {
      return false;
    }
    const p = signed.payload;
    if (!p || p.method !== method || p.path !== path || p.bodyHash !== sha3Hex(body)) return false;
    if (Math.abs(Date.now() - p.ts) > 60_000) return false;
    if (!verify(guardianPublicKey, 'keeper-request', signed)) return false;
    gc.run(Date.now() - 120_000);
    return seen.run(p.nonce, Date.now()).changes === 1;
  };
}
