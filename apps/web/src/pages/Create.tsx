import { useEffect, useRef, useState } from 'react';
import { api, getMeta, type Meta } from '../api.ts';
import { connectWallet, findWallet, savedAddress } from '../wallet.ts';
import { Link, navigate } from '../router.tsx';
import { b64 } from '../../../../packages/pq/src/index.ts';
import { normalizeTwitter, normalizeWebsite } from '../../../../packages/coin/src/links.ts';
import { feePercent, type PairKey } from '../../../../packages/coin/src/quotes.ts';
import { prepareCoinImage, type PreparedImage } from '../image.ts';
import { CoinLinks } from '../components/LaunchCard.tsx';

interface PairTerms {
  key: PairKey;
  symbol: string;
  mint: string;
  decimals: number;
  creatorFeeBps: number;
  feeSetBy: 'ingot' | 'pump';
  feeVaries: boolean;
  allowed: boolean;
  firstBuy: boolean;
  source: string;
}
interface Terms { pairs: PairTerms[] }

const PAIR_NOTE: Record<PairKey, string> = {
  sol: 'What most traders already hold. pump.fun sets the fee.',
  wbtc: 'Buybacks are paid for in bitcoin. The fee is fixed at launch.',
};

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
  const [pairKey, setPairKey] = useState<PairKey | null>(null);
  const [termsErr, setTermsErr] = useState<string | null>(null);
  const [wallet, setWallet] = useState(findWallet()?.publicKey?.toBase58() ?? '');
  const [f, setF] = useState({ name: '', symbol: '', description: '', website: '', twitter: '', initialBuy: '' });
  const [image, setImage] = useState<PreparedImage | null>(null);
  const [imageErr, setImageErr] = useState<string | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<{ id: string; sig: string; pair: PairTerms } | null>(null);

  useEffect(() => {
    getMeta().then(setMeta);
    api<Terms>('/api/launch-terms').then(setTerms).catch((e) => setTermsErr(e.message));
  }, []);

  // The chosen pair, or the first one pump.fun accepts right now.
  const pair = terms ? (terms.pairs.find((p) => p.key === pairKey) ?? terms.pairs.find((p) => p.allowed) ?? terms.pairs[0]) : null;
  const fee = pair ? feePercent(pair.creatorFeeBps) : '';

  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });

  async function pickImage(file: File | undefined) {
    if (!file) return;
    setImageErr(null);
    setImageBusy(true);
    try {
      setImage(await prepareCoinImage(file));
    } catch (e: any) {
      setImageErr(e?.message ?? String(e));
    } finally {
      setImageBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  // Cleaned links, or the reason a field is not acceptable. The server checks them again.
  const links = { website: '', twitter: '', websiteErr: null as string | null, twitterErr: null as string | null };
  try { links.website = normalizeWebsite(f.website); } catch (e: any) { links.websiteErr = e.message; }
  try { links.twitter = normalizeTwitter(f.twitter); } catch (e: any) { links.twitterErr = e.message; }

  async function launch() {
    setErr(null);
    try {
      if (!pair) throw new Error('pump.fun terms not loaded yet');
      if (!pair.allowed) throw new Error(`pump.fun is not accepting ${pair.symbol} launches with a creator fee right now.`);
      const w = findWallet();
      if (!w) throw new Error('Connect a Solana wallet (Phantom, Solflare or Backpack) to pay for the launch.');
      const user = wallet || (await connectWallet());
      setWallet(user);
      const initialBuy = pair.firstBuy ? toBaseUnits(f.initialBuy, pair.decimals) : '0';

      setBusy('Preparing transaction…');
      const { Keypair, Transaction } = await import('@solana/web3.js');
      const mint = Keypair.generate();
      const prep = await api<{ id: string; transaction: string; feeWallet: string }>('/api/launches/prepare', {
        mint: mint.publicKey.toBase58(),
        user,
        name: f.name,
        symbol: f.symbol,
        description: f.description,
        image: image ? { type: image.type, data: image.data } : undefined,
        website: links.website,
        twitter: links.twitter,
        pair: pair.key,
        initialBuy,
      });

      setBusy('Approve in your wallet…');
      const tx = Transaction.from(b64.dec(prep.transaction));
      tx.partialSign(mint);
      const { signature } = await w.signAndSendTransaction(tx);
      await api(`/api/launches/${prep.id}/submitted`, { signature });
      setDone({ id: prep.id, sig: signature, pair });
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    } finally {
      setBusy(null);
    }
  }

  const walletFound = !!findWallet();
  const blocker = !pair
    ? termsErr ? "pump.fun's launch terms couldn't be read. Reload to try again." : 'Reading launch terms from pump.fun…'
    : !pair.allowed ? `pump.fun is not accepting ${pair.symbol} launches with a creator fee right now.${terms!.pairs.some((p) => p.allowed) ? ' Pick the other pair.' : ''}`
    : !f.name ? 'Give the coin a name.'
    : f.symbol.length < 2 ? 'Give it a ticker of at least 2 characters.'
    : links.websiteErr ? links.websiteErr
    : links.twitterErr ? links.twitterErr
    : imageBusy ? 'Preparing the image…'
    : null;

  if (done)
    return (
      <div className="wrap">
        <div className="page-head center">
          <span className="eyebrow">Sent to pump.fun</span>
          <h1 className="page-title">Your coin is launching</h1>
          <p className="lede">
            The keeper now checks it on-chain: paired with {done.pair.symbol}, creator fee to the sealed fee wallet. Mining opens once it does.
          </p>
          <div className="row-flex" style={{ justifyContent: 'center', marginTop: 28 }}>
            <button className="btn primary lg" onClick={() => navigate(`/l/${done.id}`)}>Go to the launch page</button>
            <a className="btn lg" href={`https://solscan.io/tx/${done.sig}`} target="_blank" rel="noreferrer">View transaction</a>
          </div>
        </div>
      </div>
    );

  return (
    <div className="wrap">
      <div className="page-head">
        <span className="eyebrow">New launch</span>
        <h1 className="page-title">Launch a mined coin</h1>
        <p className="lede">
          pump.fun's own program creates your coin, paired with SOL or WBTC. A fresh fee wallet is the creator instead of you,
          so the creator fee can only go to buybacks and then to miners.
        </p>
      </div>

      <div className="create">
        <div className="panel">
          {meta?.demo && <div className="notice" style={{ marginBottom: 22 }}>Demo mode: this still builds a real mainnet transaction. Only sign it if you mean to launch.</div>}

<div className="form-section">Pair</div>
          <div className="pairs" role="radiogroup" aria-label="Pair">
            {terms
              ? terms.pairs.map((p) => (
                  <button
                    key={p.key} type="button" role="radio" aria-checked={pair?.key === p.key} disabled={!p.allowed}
                    className={'pair' + (pair?.key === p.key ? ' on' : '')} onClick={() => setPairKey(p.key)}
                  >
                    <span className="top"><b>{p.symbol}</b><em>{p.allowed ? `${feePercent(p.creatorFeeBps)} fee to buybacks` : 'not available right now'}</em></span>
                    <span className="note">{PAIR_NOTE[p.key]}</span>
                  </button>
                ))
              : <div className="hint" style={{ margin: 0 }}>{termsErr ? "Couldn't read the pairs from pump.fun." : 'Reading pairs from pump.fun…'}</div>}
          </div>
          <div className="hint" style={{ marginBottom: 18 }}>
            {pair?.feeSetBy === 'pump'
              ? `On SOL pairs pump.fun sets the creator fee itself: ${fee} today${pair.feeVaries ? ', changing with the coin\'s market cap' : ''}. pump.fun can change it later. All of it goes to buybacks.`
              : pair ? `On WBTC pairs the creator fee is fixed at ${fee} when the coin is created and can't be changed. All of it goes to buybacks.` : ''}
          </div>

          <div className="form-section">The coin</div>
          <div className="grid g2" style={{ gap: 14 }}>
            <div className="field"><label htmlFor="c-name">Name</label><input id="c-name" maxLength={32} value={f.name} onChange={set('name')} placeholder="Goldrush" /></div>
            <div className="field"><label htmlFor="c-sym">Ticker</label><input id="c-sym" maxLength={10} value={f.symbol} onChange={(e) => setF({ ...f, symbol: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })} placeholder="RUSH" /></div>
          </div>
          <div className="field">
            <label htmlFor="c-desc">Description</label>
            <textarea id="c-desc" rows={3} maxLength={280} value={f.description} onChange={set('description')} placeholder="What is this coin about?" />
            <div className="hint" style={{ textAlign: 'right' }}>{f.description.length} / 280</div>
          </div>
          <div className="field">
            <label htmlFor="c-img">Image</label>
            <div
              className={'upload' + (dragging ? ' over' : '') + (image ? ' has' : '')}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => { e.preventDefault(); setDragging(false); pickImage(e.dataTransfer.files[0]); }}
            >
              <img className="thumb" src={image?.preview ?? '/coin.svg'} alt="" />
              <div className="what">
                <b>{imageBusy ? 'Preparing…' : image ? 'Image ready' : 'Upload an image'}</b>
                <span>
                  {image
                    ? `${image.side} × ${image.side} px · ${Math.max(1, Math.round(image.bytes / 1024))} KB · stored on Ingot`
                    : 'Drop a picture here or choose a file. PNG, JPG, WebP or GIF, up to 10 MB.'}
                </span>
              </div>
              <div className="acts">
                <button type="button" className="btn sm" onClick={() => fileInput.current?.click()} disabled={imageBusy}>{image ? 'Replace' : 'Choose file'}</button>
                {image && <button type="button" className="btn sm ghost" onClick={() => { setImage(null); setImageErr(null); }}>Remove</button>}
              </div>
              <input ref={fileInput} id="c-img" className="sr-only" type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e) => pickImage(e.target.files?.[0])} />
            </div>
            {imageErr
              ? <div className="hint bad" role="alert">{imageErr}</div>
              : <div className="hint">Cropped to a square and saved on Ingot, so the picture can't disappear later. Leave empty for the default coin.</div>}
          </div>

          <div className="form-section">Links (optional)</div>
          <div className="grid g2" style={{ gap: 14 }}>
            <div className="field">
              <label htmlFor="c-web">Website</label>
              <input id="c-web" inputMode="url" maxLength={200} value={f.website} onChange={set('website')} placeholder="https://example.com" aria-invalid={!!links.websiteErr} />
              {links.websiteErr && <div className="hint bad" role="alert">{links.websiteErr}</div>}
            </div>
            <div className="field">
              <label htmlFor="c-x">X (Twitter)</label>
              <input id="c-x" maxLength={80} value={f.twitter} onChange={set('twitter')} placeholder="@handle or profile link" aria-invalid={!!links.twitterErr} />
              {links.twitterErr && <div className="hint bad" role="alert">{links.twitterErr}</div>}
            </div>
          </div>

          <div className="form-section">Your first buy</div>
          {pair && !pair.firstBuy ? (
            <div className="notice info" style={{ marginBottom: 18 }}>
              A {pair.symbol} launch has no room for a buy in the same transaction. Launch first, then buy on pump.fun like everyone else.
            </div>
          ) : (
            <div className="field">
              <label htmlFor="c-buy">Amount in {pair?.symbol ?? 'SOL'} (optional)</label>
              <input id="c-buy" inputMode="decimal" value={f.initialBuy} onChange={set('initialBuy')} placeholder="0.5" />
              <div className="hint">Spent from your wallet's {pair?.symbol ?? 'SOL'} in the same transaction that creates the coin. Leave empty to skip.</div>
            </div>
          )}

          <div className="form-section">Paying wallet</div>
          <div className={'wallet-row' + (wallet ? ' on' : '')} style={{ marginBottom: 20 }}>
            <i aria-hidden="true" />
            <span className={'who' + (wallet ? '' : ' none')}>{wallet || (walletFound ? 'No wallet connected' : 'No Solana wallet found in this browser')}</span>
            <button className="btn sm" onClick={() => connectWallet().then(setWallet).catch((e) => setErr(e.message))}>{wallet ? 'Change' : 'Connect'}</button>
          </div>

          {err && <div className="notice bad" style={{ marginBottom: 14 }}>{err}</div>}
          <button className="btn primary lg" style={{ width: '100%' }} disabled={!!busy || !!blocker} onClick={launch}>
            {busy ?? 'Launch on pump.fun'}
          </button>
          <div className="hint" style={{ textAlign: 'center' }}>
            {blocker ?? <>You pay pump.fun's creation cost. The fee wallet, not you, is the creator. <Link to="/security">How the keys are protected</Link></>}
          </div>
        </div>

        <aside>
          <div className="panel">
            <h3>Preview</h3>
            <div className="card-head">
              <img className="coin" src={image?.preview ?? '/coin.svg'} alt="" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="name">{f.name || 'Your coin'}</div>
                <div className="sym">${f.symbol || 'TICKER'} / {pair?.symbol ?? '…'}</div>
              </div>
              <span className="status pending">not launched</span>
            </div>
            {f.description && <p className="preview-desc">{f.description}</p>}
            <CoinLinks website={links.website} twitter={links.twitter} />
            {termsErr && <div className="notice bad" style={{ marginBottom: 10 }}>Couldn't read pump.fun: {termsErr}</div>}
            <div className="kv"><span className="k">Paired with</span><span className="v mono">{pair ? (pair.key === 'sol' ? 'SOL' : `${pair.symbol} · ${pair.mint.slice(0, 4)}…${pair.mint.slice(-4)}`) : '…'}</span></div>
            <div className="kv"><span className="k">Creator fee</span><span className="v">{pair ? <>{fee} <span className={pair.allowed ? 'ok' : 'bad'}>{!pair.allowed ? '· not accepted right now' : pair.feeSetBy === 'pump' ? '· set by pump.fun' : '· fixed at launch'}</span></> : '…'}</span></div>
            <div className="kv"><span className="k">Fee goes to</span><span className="v">buybacks, then miners</span></div>
            <div className="kv"><span className="k">Dev allocation</span><span className="v">none</span></div>
            <div className="kv"><span className="k">Our own program</span><span className="v">none, only pump.fun's</span></div>
            <div className="hint">Terms are read live from pump.fun.</div>
          </div>
          <div className="panel">
            <h3>What happens next</h3>
            <ol className="next">
              <li><b>You sign one transaction</b>pump.fun creates the coin and makes your first buy, if you set one.</li>
              <li><b>The keeper confirms it</b>It checks the pair, the fee and the creator on-chain. This takes a few minutes.</li>
              <li><b>Mining opens</b>Fees start buying the coin back, and anyone can mine it from the vault.</li>
            </ol>
          </div>
        </aside>
      </div>
    </div>
  );
}
