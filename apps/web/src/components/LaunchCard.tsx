import type { Launch } from '../api.ts';
import { Link } from '../router.tsx';
import { countdown, hashrate, tokens } from '../format.ts';
import { useNow } from '../hooks.ts';

export function CoinImage({ l, lg }: { l: Pick<Launch, 'imageUrl' | 'symbol'>; lg?: boolean }) {
  return <img className={'coin' + (lg ? ' lg' : '')} src={l.imageUrl || '/coin.svg'} alt={l.symbol} onError={(e) => ((e.target as HTMLImageElement).src = '/coin.svg')} />;
}

export function LaunchCard({ l }: { l: Launch }) {
  const now = useNow();
  const elapsed = 1 - Math.max(0, l.epochEndsAt - now) / (l.epochSeconds * 1000);
  return (
    <Link to={`/l/${l.id}`} className="panel card">
      <div className="card-head">
        <CoinImage l={l} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="name">{l.name}</div>
          <div className="sym">${l.symbol} / WBTC</div>
        </div>
        <span className={`status ${l.status}`}>{l.status}</span>
      </div>
      <div className="kv"><span className="k">In vault</span><span className="v mono">{tokens(l.vault.balance, l.decimals)} {l.symbol}</span></div>
      <div className="kv"><span className="k">Hashrate</span><span className="v mono">{hashrate(l.mining.hashrate)}</span></div>
      <div className="kv"><span className="k">Miners this epoch</span><span className="v mono">{l.mining.miners}</span></div>
      <div className="kv"><span className="k">Epoch {l.epoch} ends</span><span className="v mono">{l.status === 'live' ? countdown(l.epochEndsAt - now) : '—'}</span></div>
      <div className="meter"><i style={{ width: `${Math.min(100, Math.max(0, elapsed * 100))}%` }} /></div>
    </Link>
  );
}
