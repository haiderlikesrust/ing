import { useEffect, useState } from 'react';
import { api, getMeta, type Meta } from '../api.ts';
import { connectWallet, findWallet, savedAddress } from '../wallet.ts';
import { Link, navigate } from '../router.tsx';
import { b64 } from '../../../../packages/pq/src/index.ts';

interface Terms {
  quoteMint: string;
  quoteDecimals: number;
  quoteSource: string;
  creatorFeeBps: number;
  creatorFeeAllowed: boolean;
  maxCreatorFeeBps: number;
}

function toBaseUnits(v: string, decimals: number): string {
  const s = v.trim();
  if (!s) return '0';
  if (!/^\d*(\.\d*)?$/.test(s)) throw new Error('Initial buy must be a number');
  const [w, f = ''] = s.split('.');
  return (BigInt(w || '0') * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0')).toString();
}

export function Create() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [terms, setTerms] = useState<Terms | null>(null);
  const [termsErr, setTermsErr] = useState<string | null>(null);
  const [wallet, setWallet] = useState(findWallet()?.publicKey?.toBase58() ?? '');
  const [f, setF] = useState({ name: '', symbol: '', description: '', imageUrl: '', initialBuy: '' });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<{ id: string; sig: string } | null>(null);

  useEffect(() => {
    getMeta().then(setMeta);
    api<Terms>('/api/launch-terms').then(setTerms).catch((e) => setTermsErr(e.message));
  }, []);

  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });

  async function launch() {
    setErr(null);
    try {
      if (!terms) throw new Error('pump.fun terms not loaded yet');
      if (!terms.creatorFeeAllowed) throw new Error('pump.fun is not accepting the 1% creator fee on WBTC right now.');
      const w = findWallet();
      if (!w) throw new Error('Connect a Solana wallet (Phantom, Solflare or Backpack) to pay for the launch.');
      const user = wallet || (await connectWallet());
      setWallet(user);
      const initialBuy = toBaseUnits(f.initialBuy, terms.quoteDecimals);

      setBusy('Preparing transaction…');
      const { Keypair, Transaction } = await import('@solana/web3.js');
      const mint = Keypair.generate();
      const prep = await api<{ id: string; transaction: string; feeWallet: string }>('/api/launches/prepare', {
        mint: mint.publicKey.toBase58(),
        user,
        name: f.name,
        symbol: f.symbol,
        description: f.description,
        imageUrl: f.imageUrl,
        initialBuy,
      });

      setBusy('Approve in your wallet…');
      const tx = Transaction.from(b64.dec(prep.transaction));
      tx.partialSign(mint);
      const { signature } = await w.signAndSendTransaction(tx);
      await api(`/api/launches/${prep.id}/submitted`, { signature });
      setDone({ id: prep.id, sig: signature });
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    } finally {
      setBusy(null);
    }
  }

  if (done)
    return (
      <div className="wrap">
        <section style={{ maxWidth: 680 }}>
          <span className="kicker">sent to pump.fun</span>
          <h1 className="page-title">Your coin is launching.</h1>
          <p>
            Transaction <a className="mono" href={`https://solscan.io/tx/${done.sig}`} target="_blank" rel="noreferrer">{done.sig.slice(0, 16)}…</a>.
            The keeper checks it on-chain (WBTC quote, 1% fee to the sealed fee wallet). Mining opens once it does.
          </p>
          <button className="btn primary lg" onClick={() => navigate(`/l/${done.id}`)}>Go to the launch page</button>
        </section>
      </div>
    );

  return (
    <div className="wrap">
      <section>
        <div className="grid g2" style={{ alignItems: 'start' }}>
          <div>
            <span className="kicker">new launch</span>
            <h1 className="page-title">Launch a mined coin</h1>
            <p className="muted" style={{ fontSize: 16 }}>
              Your coin is created by pump.fun's own program, paired with WBTC. You pay the creation cost and can
              make a first buy. The <b className="ice">creator</b>, and so the 1% creator fee, is a fresh Ingot fee wallet.
              Its key is sealed to the vault's ML-KEM-1024 key the moment it's made, so every fee goes to buybacks and
              then to miners.
            </p>
            <div className="panel" style={{ marginTop: 22 }}>
              <h3>Launch terms (read live from pump.fun)</h3>
              {termsErr && <div className="notice bad">Couldn't read pump.fun: {termsErr}</div>}
              <div className="kv"><span className="k">Quote asset</span><span className="v mono">WBTC · {terms ? terms.quoteMint.slice(0, 6) + '…' : '…'}</span></div>
              <div className="kv"><span className="k">Listed via</span><span className="v">{terms?.quoteSource ?? '…'}</span></div>
              <div className="kv"><span className="k">Creator fee ("tax")</span><span className="v">{terms ? `${terms.creatorFeeBps / 100}% ${terms.creatorFeeAllowed ? '✓ accepted' : '✗ not accepted now'}` : '…'}</span></div>
              <div className="kv"><span className="k">Fee goes to</span><span className="v">sealed fee wallet → buyback → vault</span></div>
              <div className="kv"><span className="k">Dev allocation</span><span className="v">none</span></div>
              <div className="kv"><span className="k">On-chain program</span><span className="v">none, only pump.fun's</span></div>
            </div>
          </div>

          <div className="panel">
            {meta?.demo && <div className="notice" style={{ marginBottom: 16 }}>Demo mode: this builds a real mainnet transaction. Only sign it if you mean to launch.</div>}
            <div className="grid g2" style={{ gap: 14 }}>
              <div className="field"><label>Name</label><input maxLength={32} value={f.name} onChange={set('name')} placeholder="Amethyst" /></div>
              <div className="field"><label>Ticker</label><input maxLength={10} value={f.symbol} onChange={(e) => setF({ ...f, symbol: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })} placeholder="AMTH" /></div>
            </div>
            <div className="field"><label>Description</label><textarea rows={3} maxLength={280} value={f.description} onChange={set('description')} placeholder="What is this coin about?" /></div>
            <div className="field"><label>Image URL</label><input value={f.imageUrl} onChange={set('imageUrl')} placeholder="https://…/logo.png" /><div className="hint">Square PNG/JPG on https (IPFS gateway works). Leave empty for the default coin.</div></div>
            <div className="field"><label>Your first buy (WBTC, optional)</label><input inputMode="decimal" value={f.initialBuy} onChange={set('initialBuy')} placeholder="0.0005" /><div className="hint">Spent from your wallet's WBTC in the same transaction as the create. Leave empty to skip.</div></div>
            <div className="field">
              <label>Paying wallet</label>
              <div className="row-flex" style={{ flexWrap: 'nowrap' }}>
                <input className="mono" readOnly value={wallet || savedAddress() ? wallet : ''} placeholder="Not connected" />
                <button className="btn" onClick={() => connectWallet().then(setWallet).catch((e) => setErr(e.message))}>Connect</button>
              </div>
            </div>
            {err && <div className="notice bad" style={{ marginBottom: 14 }}>{err}</div>}
            <button className="btn primary lg" style={{ width: '100%' }} disabled={!!busy || !f.name || f.symbol.length < 2 || !terms?.creatorFeeAllowed} onClick={launch}>
              {busy ?? 'Launch on pump.fun'}
            </button>
            <div className="hint" style={{ textAlign: 'center' }}>
              By launching you agree the fee wallet, not you, is the pump.fun creator. <Link to="/security">How the keys are protected</Link>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
