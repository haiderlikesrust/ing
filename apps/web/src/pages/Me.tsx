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
  const [inputErr, setInputErr] = useState<string | null>(null);
  const { data, error } = usePoll<MinerView>(address ? `/api/miner/${address}` : null, 8000);
  const [proofs, setProofs] = useState<Record<string, { ok: boolean; text: string }>>({});

  function lookUp() {
    if (!isAddress(input)) return setInputErr("That doesn't look like a Solana address. Check it and try again.");
    setInputErr(null);
    saveAddress(input);
    setAddress(input);
  }

  async function checkProof(a: MinerView['allocations'][number]) {
    const key = `${a.launchId}:${a.epoch}`;
    setProofs((p) => ({ ...p, [key]: { ok: true, text: 'checking…' } }));
    try {
      const p = await api<{ amount: string; proof: string[]; root: string }>(`/api/proof/${a.launchId}/${a.epoch}/${address}`);
      // recompute the leaf and walk the SHA3 Merkle path locally
      const leaf = merkleLeaf(canonical({ launchId: a.launchId, epoch: a.epoch, address, amount: p.amount }));
      const ok = merkleVerify(leaf, p.proof, p.root) && p.amount === a.amount;
      setProofs((x) => ({ ...x, [key]: ok ? { ok, text: `in root ${p.root.slice(0, 10)}…` } : { ok, text: 'proof failed' } }));
    } catch (e: any) {
      setProofs((x) => ({ ...x, [key]: { ok: false, text: e.message } }));
    }
  }

  const paid = data?.allocations.filter((a) => a.paidTx).length ?? 0;
  const shares = data?.current.reduce((n, c) => n + c.shares, 0) ?? 0;

  return (
    <div className="wrap">
      <div className="page-head center">
        <span className="eyebrow">Rewards</span>
        <h1 className="page-title">Your rewards</h1>
        <p className="lede">Paste the address you mine to. No wallet signature is needed to look, and anyone can check any address.</p>
      </div>

      <div className="narrow">
        <form className="searchbar" onSubmit={(e) => (e.preventDefault(), lookUp())}>
          <input className="mono" aria-label="Miner address" value={input} onChange={(e) => (setInput(e.target.value.trim()), setInputErr(null))} placeholder="Solana address you mine to" spellCheck={false} />
          <button className="btn primary sm" type="submit">Look up</button>
          <button className="btn sm" type="button" onClick={() => connectWallet().then((a) => (setInput(a), setAddress(a), setInputErr(null))).catch((e) => setInputErr(e.message))}>Use wallet</button>
        </form>
        {(inputErr || error) && <div className="notice bad" style={{ marginTop: 12 }}>{inputErr || error}</div>}
      </div>

      {!address && (
        <section style={{ paddingTop: 48 }}>
          <div className="panel flush cells c3 flow">
            <div><div className="n">01</div><h4>Mine a launch</h4><p>Press start on any live coin. Your address is hashed into every share, so the work can only pay you.</p></div>
            <div><div className="n">02</div><h4>The round closes</h4><p>Every round, a slice of the vault is split by share of work. The split is committed to one Merkle root on the public ledger.</p></div>
            <div><div className="n">03</div><h4>Coins arrive</h4><p>After two post-quantum signatures approve the release, the coins are sent straight to your address.</p></div>
          </div>
          <div style={{ textAlign: 'center', marginTop: 28 }}>
            <Link to="/" className="btn">Pick a launch to mine</Link>
          </div>
        </section>
      )}

      {address && !data && !error && <section><div className="panel empty">Loading…</div></section>}

      {address && data && (
        <section style={{ paddingTop: 40 }}>
          <div className="panel flush" style={{ marginBottom: 14 }}>
            <div className="cells c4">
              <div><div className="k">Mining now</div><div className="v">{data.current.length}</div><div className="s">launch{data.current.length === 1 ? '' : 'es'} this epoch</div></div>
              <div><div className="k">Shares this epoch</div><div className="v">{shares}</div><div className="s">accepted by the pool</div></div>
              <div><div className="k">Rewards settled</div><div className="v">{data.allocations.length}</div><div className="s">epochs you earned in</div></div>
              <div><div className="k">Paid out</div><div className="v">{paid}<span className="muted" style={{ fontSize: 14 }}> / {data.allocations.length}</span></div><div className="s">{data.allocations.length - paid} awaiting release</div></div>
            </div>
          </div>

          <div className="panel flush" style={{ marginBottom: 14 }}>
            <div className="panel-head"><h3>Mining right now</h3><span className="kicker mono">{short(address, 5)}</span></div>
            {data.current.length === 0 ? (
              <div className="panel-empty"><b>No shares in an open epoch</b>Start a miner and your work shows up here within seconds.<br /><Link to="/" className="btn sm">Pick a launch</Link></div>
            ) : (
              <div className="panel-body table-wrap">
                <table>
                  <thead><tr><th>Launch</th><th className="r">Epoch</th><th className="r">Shares</th><th className="r">Work</th></tr></thead>
                  <tbody>{data.current.map((c) => (
                    <tr key={c.launch_id}><td><Link to={`/l/${c.launch_id}`}>${c.symbol}</Link></td><td className="r mono">{c.epoch}</td><td className="r mono">{c.shares}</td><td className="r mono">{work(c.units)}</td></tr>
                  ))}</tbody>
                </table>
              </div>
            )}
          </div>

          <div className="panel flush">
            <div className="panel-head"><h3>Settled rewards</h3><span className="kicker">Each row can be checked against the ledger</span></div>
            {data.allocations.length === 0 ? (
              <div className="panel-empty"><b>Nothing settled yet</b>Rewards appear when an epoch you mined in closes.</div>
            ) : (
              <div className="panel-body table-wrap">
                <table style={{ minWidth: 560 }}>
                  <thead><tr><th>Launch</th><th className="r">Epoch</th><th className="r">Amount</th><th>Status</th><th className="r">Merkle proof</th></tr></thead>
                  <tbody>{data.allocations.map((a) => {
                    const key = `${a.launchId}:${a.epoch}`;
                    const p = proofs[key];
                    return (
                      <tr key={key}>
                        <td><Link to={`/l/${a.launchId}`}>${a.symbol}</Link></td>
                        <td className="r mono">{a.epoch}</td>
                        <td className="r mono">{tokens(a.amount, a.decimals)}</td>
                        <td>{a.paidTx ? <a className="chip green" href={solscan('tx', a.paidTx)} target="_blank" rel="noreferrer">paid {short(a.paidTx)}</a> : <span className="chip gold">awaiting release</span>}</td>
                        <td className="r">{p ? <span className={'chip ' + (p.ok ? 'green' : 'red')}>{p.ok && p.text !== 'checking…' ? '✓ ' : ''}{p.text}</span> : <button className="btn sm" onClick={() => checkProof(a)}>Verify</button>}</td>
                      </tr>
                    );
                  })}</tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
