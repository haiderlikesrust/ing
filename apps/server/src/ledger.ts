// Append-only public ledger. Every buyback, epoch, vault release and vault
// rotation becomes an entry; each entry is hash-chained to the previous one
// with SHA3-256 and signed with ML-DSA-87. Anyone can download the chain and
// check it with only the ledger public key.

import { canonical, sha3Hex, sign, verify, type Signed, type SigningKey } from '../../../packages/pq/src/index.ts';
import type { Db } from './db.ts';

export interface LedgerHead {
  seq: number;
  kind: string;
  at: number;
  prevHash: string;
  bodyHash: string;
  hash: string;
}

export interface LedgerEntry {
  seq: number;
  kind: string;
  body: unknown;
  at: number;
  prevHash: string;
  hash: string;
  signed: Signed<LedgerHead>;
}

const GENESIS = sha3Hex('INGOT/v1/genesis');

export function createLedger(db: Db, key: SigningKey) {
  const last = db.prepare('SELECT seq, hash FROM ledger ORDER BY seq DESC LIMIT 1');
  const insert = db.prepare(
    'INSERT INTO ledger (seq, kind, body, prev_hash, hash, signed, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  function append(kind: string, body: unknown): LedgerEntry {
    const prev = last.get() as { seq: number; hash: string } | undefined;
    const seq = (prev?.seq ?? 0) + 1;
    const prevHash = prev?.hash ?? GENESIS;
    const at = Date.now();
    const bodyHash = sha3Hex(canonical(body));
    const hash = sha3Hex(canonical({ seq, kind, at, prevHash, bodyHash }));
    const head: LedgerHead = { seq, kind, at, prevHash, bodyHash, hash };
    const signed = sign(key, 'ledger', head);
    insert.run(seq, kind, canonical(body), prevHash, hash, JSON.stringify(signed), at);
    return { seq, kind, body, at, prevHash, hash, signed };
  }

  function list(after = 0, limit = 200): LedgerEntry[] {
    const rows = db
      .prepare('SELECT * FROM ledger WHERE seq > ? ORDER BY seq ASC LIMIT ?')
      .all(after, Math.min(limit, 1000)) as any[];
    return rows.map((r) => ({
      seq: r.seq,
      kind: r.kind,
      body: JSON.parse(r.body),
      at: r.at,
      prevHash: r.prev_hash,
      hash: r.hash,
      signed: JSON.parse(r.signed),
    }));
  }

  function recent(limit = 30): LedgerEntry[] {
    const top = (last.get() as { seq: number } | undefined)?.seq ?? 0;
    return list(Math.max(0, top - limit), limit).reverse();
  }

  return { append, list, recent };
}

/** Pure verifier, shared by the server's self-check and the browser. */
export function verifyChain(entries: LedgerEntry[], ledgerPublicKey: Uint8Array, startPrev = GENESIS) {
  let prev = startPrev;
  for (const e of entries) {
    const bodyHash = sha3Hex(canonical(e.body));
    const hash = sha3Hex(canonical({ seq: e.seq, kind: e.kind, at: e.at, prevHash: e.prevHash, bodyHash }));
    if (e.prevHash !== prev) return { ok: false, seq: e.seq, reason: 'broken chain link' };
    if (hash !== e.hash) return { ok: false, seq: e.seq, reason: 'entry hash mismatch' };
    if (canonical(e.signed.payload) !== canonical({ seq: e.seq, kind: e.kind, at: e.at, prevHash: e.prevHash, bodyHash, hash }))
      return { ok: false, seq: e.seq, reason: 'signed head does not match entry' };
    if (!verify(ledgerPublicKey, 'ledger', e.signed)) return { ok: false, seq: e.seq, reason: 'bad ML-DSA-87 signature' };
    prev = e.hash;
  }
  return { ok: true as const, count: entries.length, head: prev };
}

export { GENESIS };
