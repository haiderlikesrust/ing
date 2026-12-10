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
          Every coin's 1% creator fee buys it back into a vault sealed with post-quantum crypto. The only way coins
          leave is SHA-256 work done in your browser.
        </p>
        <div className="cta">
          <a className="btn primary lg" href="#launches">Start mining</a>
          <Link to="/launch" className="btn lg">Launch a coin</Link>
        </div>
      </div>

      <HashStream />

      <div className="grid g4">
        <div className="panel stat"><div className="k">Network hashrate</div><div className="v">{hashrate(stats?.hashrate ?? 0)}</div><div className="s">all launches</div></div>
        <div className="panel stat"><div className="k">Active miners</div><div className="v">{stats?.miners ?? '—'}</div><div className="s">last 2 minutes</div></div>
        <div className="panel stat"><div className="k">Live launches</div><div className="v">{stats ? `${stats.live} of ${stats.launches}` : '—'}</div><div className="s">mining now</div></div>
        <div className="panel stat"><div className="k">Ledger head</div><div className="v">{short(stats?.ledgerHead, 4)}</div><div className="s"><Link to="/ledger">Verify it yourself</Link></div></div>
      </div>

      <section id="launches">
        <div className="section-title"><h2>Launches</h2><Link to="/launch" className="btn sm">New launch</Link></div>
        {!launches ? (
          <div className="panel empty">Loading…</div>
        ) : launches.length === 0 ? (
          <div className="panel empty">No launches yet. <Link to="/launch">Be the first.</Link></div>
        ) : (
          <div className="grid g3">{launches.map((l) => <LaunchCard key={l.id} l={l} />)}</div>
        )}
      </section>

      <section>
        <div className="section-title"><h2>How it works</h2><span className="kicker">No presale. No dev allocation.</span></div>
        <div className="grid g4 steps">
          <div className="panel step"><h4>Launch on pump.fun</h4><p>Coins are created by pump.fun's own program, paired with WBTC, with a 1% creator fee. A Ingot fee wallet is the creator, not the dev.</p></div>
          <div className="panel step"><h4>Fees buy back</h4><p>Every trade pays 1% in WBTC. The keeper claims it and buys the coin. Every buyback is on the public ledger.</p></div>
          <div className="panel step"><h4>Stacked in the vault</h4><p>Bought coins sit in a vault whose key is sealed with ML-KEM-1024. Releases need two ML-DSA-87 signatures.</p></div>
          <div className="panel step"><h4>Mined out by hashing</h4><p>Your browser does SHA-256d work, like Bitcoin. Each epoch, a slice of the vault is paid out by share of work.</p></div>
        </div>
      </section>

      <section>
        <div className="grid g2">
          <div className="panel">
            <h3>Why mining instead of buying</h3>
            <p style={{ margin: 0 }}>
              Sniping bots win buying races. Mining pays for hashing, so a bot only earns what its hardware earns.
              The only coins anyone gets without buying are the ones the fee bought back and the network mined out.
            </p>
          </div>
          <div className="panel">
            <h3>Post-quantum, honestly</h3>
            <p style={{ margin: 0 }}>
              Everything Ingot controls uses NIST post-quantum crypto. Solana accounts themselves are still Ed25519,
              which nothing off-chain can change. <Link to="/security" className="ice">See what is and isn't covered</Link>
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
