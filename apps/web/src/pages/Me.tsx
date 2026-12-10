import { useState } from 'react';
import { api } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { short, solscan, tokens, work } from '../format.ts';
import { connectWallet, isAddress, savedAddress, saveAddress } from '../wallet.ts';
import { Link } from '../router.tsx';
import { merkleLeaf, merkleVerify, canonical } from '../../../../packages/pq/src/index.ts';

interface MinerView {
  address: string;
  current: { launch_id: string; epoch: number; units: number; shares: number; symbol: string }[];
  allocations: { launchId: string; symbol: string; name: string; decimals: number; epoch: number; amount: string; work: number; paidTx: string | null }[];
}

export function Me() {
  const [input, setInput] = useState(savedAddress());
  const [address, setAddress] = useState(isAddress(savedAddress()) ? savedAddress() : '');
  const { data, error } = usePoll<MinerView>(address ? `/api/miner/${address}` : null, 8000);
  const [proofs, setProofs] = useState<Record<string, string>>({});

  async function checkProof(a: MinerView['allocations'][number]) {
    const key = `${a.launchId}:${a.epoch}`;
    setProofs((p) => ({ ...p, [key]: 'checking…' }));
    try {
      const p = await api<{ amount: string; proof: string[]; root: string }>(`/api/proof/${a.launchId}/${a.epoch}/${address}`);
      // recompute the leaf and walk the SHA3 Merkle path locally
      const leaf = merkleLeaf(canonical({ launchId: a.launchId, epoch: a.epoch, address, amount: p.amount }));
      const ok = merkleVerify(leaf, p.proof, p.root) && p.amount === a.amount;
      setProofs((x) => ({ ...x, [key]: ok ? `✓ in root ${p.root.slice(0, 10)}…` : '✗ proof failed' }));
    } catch (e: any) {
      setProofs((x) => ({ ...x, [key]: e.message }));
    }
  }

  return (
    <div className="wrap">
      <section>
        <span className="kicker">my rewards</span>
        <h1 className="page-title">Your rewards</h1>
        <div className="panel" style={{ maxWidth: 720 }}>
          <label>Miner address</label>
          <div className="row-flex" style={{ flexWrap: 'nowrap' }}>
            <input className="mono" value={input} onChange={(e) => setInput(e.target.value.trim())} placeholder="Solana address you mine to" />
            <button className="btn" onClick={() => isAddress(input) && (saveAddress(input), setAddress(input))}>Look up</button>
            <button className="btn" onClick={() => connectWallet().then((a) => (setInput(a), setAddress(a)))}>Connect</button>
          </div>
        </div>
      </section>

      {error && <div className="notice bad">{error}</div>}
      {address && data && (
        <>
          <section>
            <div className="panel">
              <h3>Mining right now</h3>
              {data.current.length === 0 ? <div className="muted">No shares in any open epoch. <Link to="/">Pick a launch to mine.</Link></div> : (
                <table>
                  <thead><tr><th>Launch</th><th className="r">Epoch</th><th className="r">Shares</th><th className="r">Work</th></tr></thead>
                  <tbody>{data.current.map((c) => (
                    <tr key={c.launch_id}><td><Link to={`/l/${c.launch_id}`}>${c.symbol}</Link></td><td className="r mono">{c.epoch}</td><td className="r mono">{c.shares}</td><td className="r mono">{work(c.units)}</td></tr>
                  ))}</tbody>
                </table>
              )}
            </div>
          </section>
          <section>
            <div className="panel">
              <h3>Settled rewards</h3>
              {data.allocations.length === 0 ? <div className="muted">Nothing settled yet. Rewards appear when an epoch you mined in closes.</div> : (
                <table>
                  <thead><tr><th>Launch</th><th className="r">Epoch</th><th className="r">Amount</th><th>Status</th><th>Merkle proof</th></tr></thead>
                  <tbody>{data.allocations.map((a) => {
                    const key = `${a.launchId}:${a.epoch}`;
                    return (
                      <tr key={key}>
                        <td><Link to={`/l/${a.launchId}`}>${a.symbol}</Link></td>
                        <td className="r mono">{a.epoch}</td>
                        <td className="r mono">{tokens(a.amount, a.decimals)}</td>
                        <td>{a.paidTx ? <a className="ok" href={solscan('tx', a.paidTx)} target="_blank" rel="noreferrer">paid {short(a.paidTx)}</a> : <span className="warn">awaiting 2-of-2 release</span>}</td>
                        <td>{proofs[key] ? <span className="mono" style={{ fontSize: 12 }}>{proofs[key]}</span> : <button className="btn sm" onClick={() => checkProof(a)}>Verify</button>}</td>
                      </tr>
                    );
                  })}</tbody>
                </table>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
