import { HashStream } from '../components/HashStream.tsx';
import { LaunchCard } from '../components/LaunchCard.tsx';
import { usePoll } from '../hooks.ts';
import { Link } from '../router.tsx';
import { hashrate, short } from '../format.ts';
import type { Launch } from '../api.ts';

interface Stats { launches: number; live: number; hashrate: number; miners: number; ledgerHead: string | null }

export function Home() {
  const { data: launches } = usePoll<Launch[]>('/api/launches', 6000);
  const { data: stats } = usePoll<Stats>('/api/stats', 6000);
  return (
    <div className="wrap">
      <div className="hero">
        <h1>
          Stacked by fees.
          <br />
          <em>Mined by work.</em>
        </h1>
        <p className="lede">
          Every coin's creator fee buys it back into a vault sealed with post-quantum crypto. The only way coins
          leave is SHA-256 work done in your browser.
        </p>
        <div className="cta">
          <a className="btn primary lg" href="#launches">Start mining</a>
          <Link to="/launch" className="btn lg">Launch a coin</Link>
        </div>
      </div>

      <div className="panel flush">
        <HashStream />
        <div className="cells c4">
          <div><div className="k">Network hashrate</div><div className="v">{hashrate(stats?.hashrate ?? 0)}</div><div className="s">across all launches</div></div>
          <div><div className="k">Active miners</div><div className="v">{stats?.miners ?? '—'}</div><div className="s">in the last 2 minutes</div></div>
          <div><div className="k">Live launches</div><div className="v">{stats ? stats.live : '—'}</div><div className="s">{stats ? `of ${stats.launches} created` : ' '}</div></div>
          <div><div className="k">Ledger head</div><div className="v">{short(stats?.ledgerHead, 4)}</div><div className="s"><Link to="/ledger">Verify it yourself</Link></div></div>
        </div>
      </div>

      <section id="launches" style={{ paddingTop: 64 }}>
        <div className="section-title">
          <h2>Launches</h2>
          <span className="kicker">{launches ? `${launches.length} coin${launches.length === 1 ? '' : 's'} · press one to mine it` : ''}</span>
        </div>
        {!launches ? (
          <div className="panel empty">Loading…</div>
        ) : (
          <div className="cards">
            {launches.map((l) => <LaunchCard key={l.id} l={l} />)}
            <Link to="/launch" className="panel card lcard new">
              <div className="plus" aria-hidden="true">+</div>
              <b>{launches.length ? 'Launch your own' : 'Launch the first coin'}</b>
              <span>Paired with SOL or WBTC on pump.fun. One transaction, no presale.</span>
            </Link>
          </div>
        )}
      </section>

      <section>
        <div className="section-title"><h2>How it works</h2><span className="kicker">No presale. No dev allocation.</span></div>
        <div className="panel flush cells c4 flow">
          <div><div className="n">01</div><h4>Launch on pump.fun</h4><p>pump.fun's own program creates the coin, paired with SOL or WBTC. A sealed fee wallet is the creator, not the dev.</p></div>
          <div><div className="n">02</div><h4>Fees buy it back</h4><p>Every trade pays a creator fee: 1% on WBTC pairs, pump.fun's own rate on SOL pairs. The keeper claims it and buys the coin on the open market.</p></div>
          <div><div className="n">03</div><h4>Stacked in the vault</h4><p>Bought coins sit in a vault whose key is sealed with ML-KEM-1024. Releases need two ML-DSA-87 signatures.</p></div>
          <div><div className="n">04</div><h4>Mined out by hashing</h4><p>Your browser does SHA-256d work, like Bitcoin. Each epoch, a slice of the vault is paid out by share of work.</p></div>
        </div>
      </section>

      <section>
        <div className="grid g2 split">
          <div className="panel">
            <h3 className="strong">Why mining instead of buying</h3>
            <p style={{ margin: 0 }}>
              Sniping bots win buying races. Mining pays for hashing, so a bot only earns what its hardware earns.
              The only coins anyone gets without buying are the ones the fee bought back and the network mined out.
            </p>
            <div className="chips"><span className="chip">no presale</span><span className="chip">no dev allocation</span><span className="chip">no signature to mine</span></div>
          </div>
          <div className="panel">
            <h3 className="strong">Post-quantum, honestly</h3>
            <p style={{ margin: 0 }}>
              Everything Ingot controls uses NIST post-quantum crypto. Solana accounts themselves are still Ed25519,
              which nothing off-chain can change. <Link to="/security" className="ice">See what is and isn't covered</Link>
            </p>
            <div className="chips"><span className="chip gold">ML-DSA-87</span><span className="chip gold">ML-KEM-1024</span><span className="chip gold">SHA3-256</span><span className="chip gold">SHA-256d</span></div>
          </div>
        </div>
      </section>

      <section style={{ paddingBottom: 0 }}>
        <div className="panel closing">
          <h2>Got a coin in mind?</h2>
          <p>One transaction on pump.fun. The fee wallet, the vault and the mining pool are set up for you.</p>
          <div className="cta">
            <Link to="/launch" className="btn primary lg">Launch a coin</Link>
            <Link to="/security" className="btn lg">How it's secured</Link>
          </div>
        </div>
      </section>
    </div>
  );
}
