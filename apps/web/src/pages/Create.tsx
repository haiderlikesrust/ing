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
/** What an amount of SOL buys in the pair token through Jupiter (GET /api/swap/quote). */
interface SwapQuote { inAmount: string; outAmount: string; minOut: string; slippageBps: number; priceImpact: number; route: string }

/** Base units as a plain decimal, without trailing zeros. */
function fromBaseUnits(raw: string, decimals: number): string {
  const s = raw.padStart(decimals + 1, '0');
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, '');
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  // On a WBTC pair the first buy can be paid in SOL (swapped to WBTC through Jupiter first) or in WBTC already held.
  const [payWith, setPayWith] = useState<'sol' | 'pair'>('sol');
  const [quote, setQuote] = useState<{ for: string; value?: SwapQuote; error?: string } | null>(null);
  const [held, setHeld] = useState<{ lamports: string; quote: string } | null>(null);

  useEffect(() => {
    getMeta().then(setMeta);
    api<Terms>('/api/launch-terms').then(setTerms).catch((e) => setTermsErr(e.message));
  }, []);

  // The chosen pair, or the first one pump.fun accepts right now.
  const pair = terms ? (terms.pairs.find((p) => p.key === pairKey) ?? terms.pairs.find((p) => p.allowed) ?? terms.pairs[0]) : null;
  const fee = pair ? feePercent(pair.creatorFeeBps) : '';
  /** True when the first buy is typed in SOL and swapped before the launch. */
  const viaSwap = pair?.key === 'wbtc' && pair.firstBuy && payWith === 'sol';
  let buyUnits = '0';
  let buyErr: string | null = null;
  try { buyUnits = pair?.firstBuy ? toBaseUnits(f.initialBuy, viaSwap ? 9 : pair.decimals) : '0'; } catch (e: any) { buyErr = e.message; }
  if (!buyErr && viaSwap && buyUnits !== '0' && BigInt(buyUnits) < 1_000_000n) buyErr = 'The smallest first buy paid in SOL is 0.001 SOL.';

  // Live estimate of what the SOL buys, a moment after typing stops.
  useEffect(() => {
    if (!viaSwap || buyErr || buyUnits === '0') return setQuote(null);
    let alive = true;
    const t = setTimeout(() => {
      api<SwapQuote>(`/api/swap/quote?lamports=${buyUnits}`)
        .then((value) => alive && setQuote({ for: buyUnits, value }))
        .catch((e) => alive && setQuote({ for: buyUnits, error: e.message }));
    }, 700);
    return () => { alive = false; clearTimeout(t); };
  }, [viaSwap, buyUnits, buyErr]);

  // What the connected wallet holds, to show next to the amount.
  useEffect(() => {
    setHeld(null);
    if (!wallet || pair?.key !== 'wbtc') return;
    let alive = true;
    api<{ lamports: string; quote: string }>(`/api/balances/${wallet}`).then((b) => alive && setHeld(b)).catch(() => {});
    return () => { alive = false; };
  }, [wallet, pair?.key]);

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
    let swapped: string | null = null;
    try {
      if (!pair) throw new Error('pump.fun terms not loaded yet');
      if (!pair.allowed) throw new Error(`pump.fun is not accepting ${pair.symbol} launches with a creator fee right now.`);
      const w = findWallet();
      if (!w) throw new Error('Connect a Solana wallet (Phantom, Solflare or Backpack) to pay for the launch.');
      const user = wallet || (await connectWallet());
      setWallet(user);
      if (buyErr) throw new Error(buyErr);
      let initialBuy = buyUnits;
      const { Keypair, Transaction, VersionedTransaction } = await import('@solana/web3.js');

      if (viaSwap && buyUnits !== '0') {
        // Step 1 of 2: SOL becomes WBTC in the launcher's own wallet. The launch then spends the least the swap can return.
        setBusy('Preparing the swap…');
        const swap = await api<SwapQuote & { transaction: string }>('/api/swap/prepare', { user, lamports: buyUnits });
        setBusy(`Approve the swap in your wallet (1 of 2): ${f.initialBuy} SOL for about ${fromBaseUnits(swap.outAmount, pair.decimals)} ${pair.symbol}…`);
        const { signature } = await w.signAndSendTransaction(VersionedTransaction.deserialize(b64.dec(swap.transaction)));
        setBusy('Waiting for the swap to confirm…');
        let status = 'pending';
        for (let i = 0; i < 45 && status === 'pending'; i++) {
          await sleep(2000);
          status = await api<{ status: string }>(`/api/tx/${signature}`).then((s) => s.status, () => 'pending');
        }
        if (status === 'failed') throw new Error('The swap failed on-chain, so no SOL was swapped. Try again.');
        // From here the SOL is WBTC in the wallet: if anything below fails, pay the next attempt with it.
        swapped = fromBaseUnits(swap.minOut, pair.decimals);
        if (status !== 'confirmed') throw new Error('The swap has not confirmed after 90 seconds.');
        initialBuy = swap.minOut;
      }

      setBusy('Preparing transaction…');
      const mint = Keypair.generate();
      const prep = await api<{ id: string; transaction: string; version?: 'legacy' | 0; feeWallet: string }>('/api/launches/prepare', {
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

      setBusy(swapped ? 'Approve the launch in your wallet (2 of 2)…' : 'Approve in your wallet…');
      let tx;
      if (prep.version === 0) {
        tx = VersionedTransaction.deserialize(b64.dec(prep.transaction));
        tx.sign([mint]);
      } else {
        tx = Transaction.from(b64.dec(prep.transaction));
        tx.partialSign(mint);
      }
      const { signature } = await w.signAndSendTransaction(tx);
      await api(`/api/launches/${prep.id}/submitted`, { signature });
      setDone({ id: prep.id, sig: signature, pair });
    } catch (e: any) {
      const message = e?.message ?? String(e);
      if (swapped) {
        // The SOL is already WBTC in their wallet: set the form up to spend that instead of swapping again.
        setPayWith('pair');
        setF((v) => ({ ...v, initialBuy: swapped! }));
        setErr(`${message} Your swap was sent: once it confirms, at least ${swapped} ${pair?.symbol ?? 'WBTC'} is in your wallet. The first buy is now set to be paid with it, so pressing launch again will not swap twice.`);
      } else setErr(message);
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
    : buyErr ? buyErr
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
              A first buy on a {pair.symbol} pair is not available right now. Launch first, then buy on pump.fun like everyone else.
            </div>
          ) : (
            <div className="field">
              {pair?.key === 'wbtc' && (
                <div className="seg" role="radiogroup" aria-label="Pay the first buy with">
                  {(['sol', 'pair'] as const).map((k) => (
                    <button key={k} type="button" role="radio" aria-checked={payWith === k} className={payWith === k ? 'on' : ''} onClick={() => { setPayWith(k); setF({ ...f, initialBuy: '' }); }}>
                      Pay with {k === 'sol' ? 'SOL' : pair.symbol}
                    </button>
                  ))}
                </div>
              )}
              <label htmlFor="c-buy">Amount in {viaSwap ? 'SOL' : pair?.symbol ?? 'SOL'} (optional)</label>
              <input id="c-buy" inputMode="decimal" value={f.initialBuy} onChange={set('initialBuy')} placeholder={pair?.key === 'wbtc' && !viaSwap ? '0.0005' : '0.5'} aria-invalid={!!buyErr} />
              {buyErr && <div className="hint bad" role="alert">{buyErr}</div>}
              {viaSwap ? (
                <>
                  {buyUnits !== '0' && !buyErr && (
                    <div className="swap-quote" aria-live="polite">
                      {quote?.for !== buyUnits ? 'Getting a price from Jupiter…'
                        : quote.error ? <span className="bad">{quote.error}</span>
                        : quote.value ? <>≈ <b>{fromBaseUnits(quote.value.outAmount, pair!.decimals)} {pair!.symbol}</b> · at least {fromBaseUnits(quote.value.minOut, pair!.decimals)} · via {quote.value.route || 'Jupiter'}{quote.value.priceImpact >= 0.01 ? <span className="bad"> · moves the price {(quote.value.priceImpact * 100).toFixed(1)}%</span> : null}</>
                        : null}
                    </div>
                  )}
                  <div className="hint">
                    Two approvals. First Jupiter swaps your SOL to {pair!.symbol} in your own wallet; then one transaction creates the coin and buys with
                    the least the swap can return, so nobody can buy ahead of you. Anything the swap returns above that stays in your wallet as {pair!.symbol}.
                    If the launch does not go through after the swap, you keep the {pair!.symbol}. Leave empty to skip.
                  </div>
                </>
              ) : (
                <div className="hint">
                  Spent from your wallet's {pair?.symbol ?? 'SOL'} in the same transaction that creates the coin
                  {pair?.key === 'wbtc' && held ? ` (you hold ${fromBaseUnits(held.quote, pair.decimals)} ${pair.symbol})` : ''}. Leave empty to skip.
                </div>
              )}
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
              <li><b>You sign {viaSwap && buyUnits !== '0' ? 'two transactions' : 'one transaction'}</b>{viaSwap && buyUnits !== '0' ? `A Jupiter swap from SOL to ${pair!.symbol}, then the launch: pump.fun creates the coin and makes your first buy.` : 'pump.fun creates the coin and makes your first buy, if you set one.'}</li>
              <li><b>The keeper confirms it</b>It checks the pair, the fee and the creator on-chain. This takes a few minutes.</li>
              <li><b>Mining opens</b>Fees start buying the coin back, and anyone can mine it from the vault.</li>
            </ol>
          </div>
        </aside>
      </div>
    </div>
  );
}
