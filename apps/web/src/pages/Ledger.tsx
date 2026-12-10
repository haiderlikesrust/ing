import { useEffect, useState } from 'react';
import { api, getMeta, type Meta } from '../api.ts';
import { verifyChain, type LedgerEntry } from '../../../server/src/ledger.ts';
import { b64 } from '../../../../packages/pq/src/index.ts';
import { ago } from '../format.ts';

export function Ledger() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [entries, setEntries] = useState<LedgerEntry[] | null>(null);
  const [result, setResult] = useState<{ ok: boolean; reason?: string; seq?: number; count?: number; ms: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    setErr(null);
    setResult(null);
    try {
      const [m, all] = await Promise.all([getMeta(), api<LedgerEntry[]>('/api/ledger?after=0')]);
      setMeta(m);
      setEntries(all);
      // verify every hash link and every ML-DSA-87 signature locally, in this tab
      const t0 = performance.now();
      const r = verifyChain(all, b64.dec(m.pq.ledger.publicKey));
      setResult({ ...r, ms: performance.now() - t0 } as any);
    } catch (e: any) {
      setErr(e.message);
    }
  }
  useEffect(() => {
    load();
  }, []);

  return (
    <div className="wrap">
      <section>
        <span className="kicker">public ledger</span>
        <h1 className="page-title">Every buyback, epoch and release</h1>
        <p className="muted" style={{ maxWidth: 760 }}>
          Each entry is hash-chained to the one before it with SHA3-256 and signed with ML-DSA-87. Your browser downloaded the whole chain and checked
          every link and every signature against the ledger public key below. Compare that key's fingerprint with the one Ingot publishes, and
          no server can rewrite history without it showing here.
        </p>

        <div className="grid g3">
          <div className="panel stat">
            <div className="k">Verification</div>
            <div className={'v ' + (result ? (result.ok ? 'ok' : 'bad') : '')}>{result ? (result.ok ? 'VALID' : 'BROKEN') : err ? 'error' : 'checking…'}</div>
            <div className="s">{result ? (result.ok ? `${result.count} entries · ${result.ms.toFixed(0)} ms in-browser` : `entry ${result.seq}: ${result.reason}`) : err}</div>
          </div>
          <div className="panel stat">
            <div className="k">Ledger key</div>
            <div className="v mono" style={{ fontSize: 18 }}>{meta?.pq.ledger.fingerprint ?? '…'}</div>
            <div className="s">{meta?.pq.ledger.alg} · FIPS 204</div>
          </div>
          <div className="panel stat">
            <div className="k">Guardian key</div>
            <div className="v mono" style={{ fontSize: 18 }}>{meta?.pq.guardian.fingerprint ?? '…'}</div>
            <div className="s">co-signs every vault release</div>
          </div>
        </div>
      </section>

      <section>
        <div className="panel">
          <div className="row-flex" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <h3 style={{ margin: 0 }}>Entries (newest first)</h3>
            <button className="btn sm" onClick={load}>Re-verify</button>
          </div>
          {!entries ? <div className="muted">Loading…</div> : [...entries].reverse().map((e) => (
            <div className="ledger-entry" key={e.seq}>
              <div className="mono muted">#{e.seq}</div>
              <div>
                <div className="kind">{e.kind}</div>
                <div className="muted" style={{ fontSize: 12 }}>{ago(e.at)}</div>
              </div>
              <pre>{JSON.stringify(e.body, null, 1).replace(/^\{\n|\n\}$/g, '').replace(/^ /gm, '')}</pre>
              <div className="mono muted" style={{ fontSize: 11.5 }}>
                sha3 {e.hash.slice(0, 16)}…
                <br />
                <span className="pq-badge">{e.signed.alg} ✓</span>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
