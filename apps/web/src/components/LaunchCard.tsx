import type { Launch } from '../api.ts';
import { Link } from '../router.tsx';
import { countdown, hashrate, tokens } from '../format.ts';
import { useNow } from '../hooks.ts';

export function CoinImage({ l, lg }: { l: Pick<Launch, 'imageUrl' | 'symbol'>; lg?: boolean }) {
  return <img className={'coin' + (lg ? ' lg' : '')} src={l.imageUrl || '/coin.svg'} alt="" onError={(e) => ((e.target as HTMLImageElement).src = '/coin.svg')} />;
}

export function LaunchCard({ l }: { l: Launch }) {
  const now = useNow();
  const elapsed = 1 - Math.max(0, l.epochEndsAt - now) / (l.epochSeconds * 1000);
  const next = (BigInt(l.vault.balance) * BigInt(l.emissionBps)) / 10_000n;
  return (
    <Link to={`/l/${l.id}`} className="panel card lcard">
      <div className="card-head">
        <CoinImage l={l} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="name">{l.name}</div>
          <div className="sym">${l.symbol} / WBTC</div>
        </div>
        <span className={`status ${l.status}`}>{l.status}</span>
      </div>
      <div>
        <div className="cap">In the vault</div>
        <div className="big">{tokens(l.vault.balance, l.decimals)}<span>{l.symbol}</span></div>
      </div>
      <div className="mini">
        <div><div className="k">Hashrate</div><div className="v">{hashrate(l.mining.hashrate)}</div></div>
        <div><div className="k">Miners</div><div className="v">{l.mining.miners}</div></div>
        <div><div className="k">Next release</div><div className="v">{tokens(next, l.decimals)}</div></div>
      </div>
      <div>
        <div className="epoch-row">
          <span>Epoch {l.epoch}</span>
          <b>{l.status === 'live' ? countdown(l.epochEndsAt - now) : '—'}</b>
        </div>
        <div className="meter"><i style={{ width: `${Math.min(100, Math.max(0, elapsed * 100))}%` }} /></div>
      </div>
    </Link>
  );
}
