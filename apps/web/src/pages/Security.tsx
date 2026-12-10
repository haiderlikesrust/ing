import { useEffect, useState } from 'react';
import { getMeta, type Bitcoin, type Meta } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { prizeRule } from '../components/BitcoinTicket.tsx';

const rows: [string, string, string, 'pq' | 'partial' | 'classical'][] = [
  ['Mining challenges', 'ML-DSA-65 (FIPS 204)', 'Your browser checks every challenge before hashing. A spoofed server cannot redirect your work.', 'pq'],
  ['Proof of work', 'SHA-256d', 'Hash-based. A quantum computer gets at most a square-root speed-up (Grover), and difficulty absorbs it like any faster miner.', 'pq'],
  ['Public ledger', 'SHA3-256 chain + ML-DSA-87', 'Every buyback, epoch and release is chained and signed. Anyone can verify the whole history.', 'pq'],
  ['Reward allocations', 'SHA3-256 Merkle tree', 'Each epoch\'s payouts commit to one root on the signed ledger. You can check your own leaf.', 'pq'],
  ['Vault release approval', '2-of-2 ML-DSA-87', 'The oracle signs the epoch\'s payout root. The keeper recomputes it, checks policy limits and co-signs before any transfer.', 'pq'],
  ['Keeper ↔ server API', 'ML-DSA-87 per request', 'Every request is signed and replay-protected, so a broken transport still can\'t forge one.', 'pq'],
  ['Vault & fee-wallet keys at rest', 'ML-KEM-1024 + AES-256-GCM', 'Keys are sealed the moment they\'re created. The public server can make fee wallets but can never spend from them.', 'pq'],
  ['KEM key at rest', 'scrypt + AES-256-GCM', 'The ML-KEM secret itself is passphrase-encrypted on the keeper host. 256-bit symmetric keys keep about 128-bit security against quantum attackers.', 'pq'],
  ['Vault rotation', 'fresh address on a schedule', 'Funds move to a brand-new vault address regularly, so no single key holds value for long.', 'partial'],
  ['Browser ↔ server transport', 'TLS 1.3 hybrid X25519MLKEM768', 'Modern browsers already negotiate a post-quantum hybrid key exchange when the host supports it (e.g. Cloudflare).', 'partial'],
  ['Solana accounts & signatures', 'Ed25519', 'Every Solana wallet, including the vault, is an Ed25519 key, and its address is its public key. Without an on-chain program nobody can change that. This is the one layer Ingot does not control.', 'classical'],
];

export function Security() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const { data: bitcoin } = usePoll<Bitcoin>('/api/bitcoin', 120_000);
  const table: typeof rows = bitcoin?.enabled
    ? [...rows, ['Bitcoin ticket', 'SHA-256d on real Bitcoin headers', `Shares are hashed over Bitcoin block headers from a solo mining pool. A block would pay one Bitcoin address held by Ingot, which then pays the prize by hand (${prizeRule(bitcoin.prize)}). That split is Ingot's promise, not something code enforces.`, 'classical']]
    : rows;
  useEffect(() => {
    getMeta().then(setMeta);
  }, []);
  return (
    <div className="wrap">
      <div className="page-head" style={{ maxWidth: 780 }}>
        <span className="eyebrow">Security</span>
        <h1 className="page-title">What's post-quantum, and what isn't</h1>
        <p className="lede">
          Ingot uses no on-chain program of its own. Everything it runs off-chain uses the NIST post-quantum standards: ML-DSA (FIPS 204), ML-KEM (FIPS 203) and SHA-3 (FIPS 202).
          The one exception is Solana itself. Its accounts are Ed25519, and we say so plainly instead of hiding it.
        </p>
      </div>
      <section style={{ paddingTop: 12 }}>
        <div className="panel table-wrap">
          <table style={{ minWidth: 680 }}>
            <thead><tr><th>Layer</th><th>Primitive</th><th>What it protects</th><th>Status</th></tr></thead>
            <tbody>
              {table.map(([layer, prim, what, s]) => (
                <tr key={layer}>
                  <td style={{ fontWeight: 500 }}>{layer}</td>
                  <td className="mono" style={{ color: 'var(--accent)', fontSize: 12.5 }}>{prim}</td>
                  <td className="muted">{what}</td>
                  <td>{s === 'pq' ? <span className="status live">post-quantum</span> : s === 'partial' ? <span className="status pending">mitigated</span> : <span className="status paused">classical</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section>
        <div className="grid g2">
          <div className="panel">
            <h3>Published keys</h3>
            {meta && (
              <>
                <div className="kv"><span className="k">Challenge · {meta.pq.challenge.alg}</span><span className="v mono">{meta.pq.challenge.fingerprint}</span></div>
                <div className="kv"><span className="k">Ledger / oracle · {meta.pq.ledger.alg}</span><span className="v mono">{meta.pq.ledger.fingerprint}</span></div>
                <div className="kv"><span className="k">Guardian · {meta.pq.guardian.alg}</span><span className="v mono">{meta.pq.guardian.fingerprint}</span></div>
                <div className="kv"><span className="k">Vault seal · {meta.pq.vaultKem.alg}</span><span className="v mono">{meta.pq.vaultKem.fingerprint}</span></div>
              </>
            )}
            <div className="hint">Fingerprint = first 64 bits of SHA3-256(public key). Full keys: <a href="/api/meta">/api/meta</a></div>
          </div>
          <div className="panel">
            <h3>Where the keys live</h3>
            <div className="kv"><span className="k">Public server</span><span className="v">challenge + ledger signing keys only</span></div>
            <div className="kv"><span className="k">Keeper host</span><span className="v">guardian key, sealed vault/fee keys, KEM key (passphrase-wrapped)</span></div>
            <div className="kv"><span className="k">Server can spend vault?</span><span className="v ok">no: it never holds the ML-KEM secret</span></div>
            <div className="kv"><span className="k">Keeper can pay without oracle?</span><span className="v ok">no: it only pays oracle-signed Merkle roots</span></div>
          </div>
        </div>
      </section>
    </div>
  );
}
