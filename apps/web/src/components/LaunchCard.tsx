import type { Launch } from '../api.ts';
import { Link } from '../router.tsx';
import { countdown, hashrate, tokens } from '../format.ts';
import { useNow } from '../hooks.ts';
import { twitterUrl } from '../../../../packages/coin/src/links.ts';

export function CoinImage({ l, lg }: { l: Pick<Launch, 'imageUrl' | 'symbol'>; lg?: boolean }) {
  return <img className={'coin' + (lg ? ' lg' : '')} src={l.imageUrl || '/coin.svg'} alt="" onError={(e) => ((e.target as HTMLImageElement).src = '/coin.svg')} />;
}

/** The creator's website and X profile, when they gave them. Renders nothing otherwise. */
export function CoinLinks({ website, twitter }: { website: string; twitter: string }) {
  if (!website && !twitter) return null;
  return (
    <div className="coin-links">
      {website && (
        <a href={website} target="_blank" rel="noreferrer nofollow ugc">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true"><circle cx="8" cy="8" r="6.2" /><path d="M1.8 8h12.4M8 1.8c2 2 2 10.4 0 12.4M8 1.8c-2 2-2 10.4 0 12.4" /></svg>
          <span>{website.replace(/^https:\/\/(www\.)?/, '').replace(/\/$/, '')}</span>
        </a>
      )}
      {twitter && (
        <a href={twitterUrl(twitter)} target="_blank" rel="noreferrer nofollow ugc">
          <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M12.2 1.5h2.2L9.6 7l5.6 7.5h-4.4L7.4 10l-3.9 4.5H1.3l5.1-5.9L1 1.5h4.5l3.1 4.1 3.6-4.1zm-.8 11.7h1.2L4.7 2.7H3.4l8 10.5z" /></svg>
          <span>@{twitter}</span>
        </a>
      )}
    </div>
  );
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
          <div className="sym">${l.symbol} / {l.quote.symbol}</div>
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
