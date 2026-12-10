import { useEffect, useMemo, useRef, useState } from 'react';
import type { Bitcoin, LaunchDetail } from '../api.ts';
import { usePoll, useNow } from '../hooks.ts';
import { ago, countdown, every, hashrate, longTime, short, solscan, tokens, work } from '../format.ts';
import { blockSeconds, prizeRule } from '../components/BitcoinTicket.tsx';
import { CoinImage, CoinLinks } from '../components/LaunchCard.tsx';
import { Miner, type MinerStats } from '../mining/miner.ts';
import { connectWallet, isAddress, savedAddress, saveAddress } from '../wallet.ts';
import { Link } from '../router.tsx';
import { feePercent } from '../../../../packages/coin/src/quotes.ts';

export function LaunchPage({ id }: { id: string }) {
  const { data: l, error } = usePoll<LaunchDetail>(`/api/launches/${id}`, 4000);
  const now = useNow();
  if (error && !l) return <div className="wrap"><section><div className="notice bad">{error}</div></section></div>;
  if (!l) return <div className="wrap"><section><div className="panel empty">Loading…</div></section></div>;

  const emission = (BigInt(l.vault.balance) * BigInt(l.emissionBps)) / 10_000n;
  const quoteShown = l.quote.key === 'sol' ? 4 : 6; // decimals shown for buyback amounts
  return (
    <div className="wrap">
      <section>
        <div className="row-flex" style={{ gap: 18, marginBottom: 22 }}>
          <CoinImage l={l} lg />
          <div style={{ flex: 1, minWidth: 240 }}>
            <div className="kicker">${l.symbol} · paired with {l.quote.symbol} · {feePercent(l.creatorFeeBps)} fee to buybacks</div>
            <h1 className="page-title">{l.name}</h1>
            <div className="muted">{l.description}</div>
            <CoinLinks website={l.website} twitter={l.twitter} />
          </div>
          <div className="row-flex">
            <span className={`status ${l.status}`}>{l.status}</span>
            {l.mint && <a className="btn sm" href={`https://pump.fun/coin/${l.mint}`} target="_blank" rel="noreferrer">Trade on pump.fun ↗</a>}
          </div>
        </div>

        <div className="grid g4">
          <div className="panel stat"><div className="k">In the vault</div><div className="v">{tokens(l.vault.balance, l.decimals)}</div><div className="s">{l.symbol} · <span className="pq-badge">ML-KEM-1024 sealed</span></div></div>
          <div className="panel stat"><div className="k">Next release</div><div className="v">{tokens(emission, l.decimals)}</div><div className="s">{l.emissionBps / 100}% of vault · epoch {l.epoch}</div></div>
          <div className="panel stat"><div className="k">Epoch ends in</div><div className="v">{l.status === 'live' ? countdown(l.epochEndsAt - now) : '—'}</div><div className="s">pays {every(l.epochSeconds)}</div></div>
          <div className="panel stat"><div className="k">Network</div><div className="v">{hashrate(l.mining.hashrate)}</div><div className="s">{l.mining.active} active · {l.mining.miners} this epoch</div></div>
        </div>
      </section>

      {l.status === 'live' ? (
        <MinerPanel launch={l} emission={emission} />
      ) : (
        <div className="notice">
          {l.status === 'pending'
            ? `This launch is waiting for the keeper to confirm the coin on-chain (paired with ${l.quote.symbol}, creator fee to the sealed fee wallet). Mining opens right after.`
            : l.status === 'failed'
              ? 'This launch never reached the chain: its create transaction did not go through, so no coin was made and nothing was spent on it.'
              : 'Mining is paused for this launch.'}
        </div>
      )}

      <section>
        <div className="grid g2">
          <div className="panel">
            <h3>Leaderboard · epoch {l.epoch}</h3>
            {l.leaderboard.length === 0 ? <div className="muted">No shares yet this epoch. Be first.</div> : (
              <table>
                <thead><tr><th>#</th><th>Miner</th><th className="r">Work</th><th className="r">Share</th></tr></thead>
                <tbody>
                  {l.leaderboard.map((m, i) => (
                    <tr key={m.address}>
                      <td className="muted">{i + 1}</td>
                      <td className="mono">{short(m.address, 5)}</td>
                      <td className="r mono">{work(m.units)}</td>
                      <td className="r mono">{l.mining.epochWork ? ((m.units / l.mining.epochWork) * 100).toFixed(1) : 0}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="panel">
            <h3>Vault</h3>
            <div className="kv"><span className="k">Address</span><span className="v mono">{l.vault.address ? <a href={solscan('account', l.vault.address)} target="_blank" rel="noreferrer">{short(l.vault.address, 6)}</a> : 'not funded yet'}</span></div>
            <div className="kv"><span className="k">Key protection</span><span className="v">ML-KEM-1024 + AES-256-GCM</span></div>
            <div className="kv"><span className="k">Releases need</span><span className="v">2-of-2 ML-DSA-87 (oracle + guardian)</span></div>
            <div className="kv"><span className="k">Buybacks</span><span className="v mono">{l.buybacks.count} · {tokens(l.buybacks.quoteIn, l.quote.decimals, quoteShown)} {l.quote.symbol} in</span></div>
            <div className="kv"><span className="k">Mined out so far</span><span className="v mono">{tokens(l.distributed, l.decimals)} {l.symbol}</span></div>
            <div className="kv"><span className="k">Last vault report</span><span className="v">{l.vault.reportedAt ? ago(l.vault.reportedAt) : '—'}</span></div>
            {l.mint && <div className="kv"><span className="k">Mint</span><span className="v mono"><a href={solscan('token', l.mint)} target="_blank" rel="noreferrer">{short(l.mint, 6)}</a></span></div>}
          </div>
        </div>
      </section>

      <section>
        <div className="grid g2">
          <div className="panel">
            <h3>Settled epochs</h3>
            {l.epochs.length === 0 ? <div className="muted">First epoch still running.</div> : (
              <table>
                <thead><tr><th>Epoch</th><th className="r">Miners</th><th className="r">Paid out</th><th>Merkle root (SHA3)</th></tr></thead>
                <tbody>
                  {l.epochs.map((e) => (
                    <tr key={e.epoch}>
                      <td className="mono">{e.epoch}</td>
                      <td className="r mono">{e.miners}</td>
                      <td className="r mono">{tokens(e.reward, l.decimals)}</td>
                      <td className="mono muted">{e.merkle_root.slice(0, 16)}…</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="panel">
            <h3>Recent buybacks</h3>
            {l.recentBuybacks.length === 0 ? <div className="muted">No buybacks yet. They start once trading fees accrue.</div> : (
              <table>
                <thead><tr><th>When</th><th className="r">{l.quote.symbol} in</th><th className="r">{l.symbol} out</th><th>Tx</th></tr></thead>
                <tbody>
                  {l.recentBuybacks.map((b, i) => (
                    <tr key={i}>
                      <td className="muted">{ago(b.at)}</td>
                      <td className="r mono">{tokens(b.quote_in, l.quote.decimals, quoteShown)}</td>
                      <td className="r mono">{tokens(b.tokens_out, l.decimals)}</td>
                      <td className="mono">{b.tx === 'demo' ? <span className="muted">demo</span> : <a href={solscan('tx', b.tx)} target="_blank" rel="noreferrer">{short(b.tx)}</a>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function MinerPanel({ launch, emission }: { launch: LaunchDetail; emission: bigint }) {
  const cores = navigator.hardwareConcurrency || 4;
  const { data: bitcoin } = usePoll<Bitcoin>('/api/bitcoin', 60_000);
  const [address, setAddress] = useState(savedAddress());
  const [threads, setThreads] = useState(Math.max(1, Math.floor(cores / 2)));
  const [intensity, setIntensity] = useState(0.8);
  const [stats, setStats] = useState<MinerStats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const miner = useRef<Miner | null>(null);

  useEffect(() => () => miner.current?.stop(), []);

  const valid = isAddress(address);
  const running = stats?.running ?? false;

  const start = async () => {
    setErr(null);
    if (!valid) return setErr('Enter or connect the Solana address that should receive rewards.');
    saveAddress(address);
    miner.current?.stop();
    const m = new Miner(launch.id, address);
    miner.current = m;
    m.subscribe(setStats);
    await m.start(threads, intensity);
  };
  const stop = () => miner.current?.stop();

  const myShare = stats && stats.epochWork > 0 ? stats.minerWork / stats.epochWork : 0;
  const estReward = useMemo(() => (myShare > 0 ? (emission * BigInt(Math.round(myShare * 1e6))) / 1_000_000n : 0n), [emission, myShare]);

  return (
    <section>
      <div className="miner-hero">
        <div className={'panel rig' + (running ? ' on' : '')}>
          <div className="glow" />
          <h3>Your miner</h3>
          <div className="rate">{hashrate(stats?.hashrate ?? 0)}</div>
          <div className="muted" style={{ marginBottom: 18 }}>
            {running ? (
              <>Hashing on {stats?.threads} thread{stats?.threads === 1 ? '' : 's'} · difficulty {stats?.bits} bits · challenge {stats?.challengeVerified ? <span className="ok">ML-DSA-65 verified</span> : 'pending'}</>
            ) : 'Idle. Your device only mines while this tab is open and you press start.'}
          </div>

          <div className="field">
            <label>Reward address (Solana)</label>
            <div className="row-flex" style={{ flexWrap: 'nowrap' }}>
              <input className="mono" placeholder="Your wallet address" value={address} disabled={running} onChange={(e) => setAddress(e.target.value.trim())} />
              <button className="btn" disabled={running} onClick={() => connectWallet().then(setAddress).catch((e) => setErr(e.message))}>Connect</button>
            </div>
            <div className="hint">Mining needs no signature. Every piece of work is issued to your address alone, so nobody can claim your shares.</div>
          </div>

          <div className="grid g2" style={{ gap: 14 }}>
            <div className="field slider">
              <label style={{ margin: 0, minWidth: 64 }}>Threads</label>
              <input type="range" min={1} max={cores} value={threads} disabled={running} onChange={(e) => setThreads(Number(e.target.value))} />
              <span className="mono">{threads}/{cores}</span>
            </div>
            <div className="field slider">
              <label style={{ margin: 0, minWidth: 64 }}>Intensity</label>
              <input type="range" min={0.2} max={1} step={0.05} value={intensity} onChange={(e) => { const v = Number(e.target.value); setIntensity(v); miner.current?.setIntensity(v); }} />
              <span className="mono">{Math.round(intensity * 100)}%</span>
            </div>
          </div>

          {(err || stats?.error) && <div className="notice bad" style={{ marginBottom: 14 }}>{err || stats?.error}</div>}
          {running ? <button className="btn stop lg" onClick={stop}>Stop mining</button> : <button className="btn primary lg" onClick={start}>Start mining ${launch.symbol}</button>}
        </div>

        <div className="panel">
          <h3>This session</h3>
          <div className="grid g2" style={{ gap: 10 }}>
            <div className="stat"><div className="k">Shares</div><div className="v">{stats?.accepted ?? 0}<span className="muted" style={{ fontSize: 14 }}> / {stats?.rejected ?? 0} rej</span></div></div>
            <div className="stat"><div className="k">Hashes</div><div className="v">{work(stats?.hashes ?? 0)}</div></div>
            <div className="stat"><div className="k">Your epoch share</div><div className="v">{(myShare * 100).toFixed(2)}%</div></div>
            <div className="stat"><div className="k">Est. reward</div><div className="v">≈{tokens(estReward, launch.decimals)}</div></div>
          </div>
          {stats?.btc && (
            <div className="ticket">
              <div className="ticket-top">
                <span className="eyebrow">Bitcoin ticket</span>
                <span className="muted">block {stats.btc.height.toLocaleString()}</span>
              </div>
              <div className="ticket-bits">
                <b>{stats.btc.best}</b> of {stats.btc.needBits} zero bits
              </div>
              <div className="meter"><i style={{ width: `${Math.min(100, (stats.btc.best / stats.btc.needBits) * 100)}%` }} /></div>
              <div className="muted ticket-note">
                {stats.btc.block
                  ? 'One of your hashes met Bitcoin\'s target and was sent to the network. It is recorded in the ledger.'
                  : <>Your closest hash to a real Bitcoin block. Each extra bit is twice as hard{bitcoin?.difficulty && stats.hashrate > 0 ? <>; at this speed a block would take about {longTime(blockSeconds(bitcoin, stats.hashrate))}</> : null}. {bitcoin ? `If it ever hits: ${prizeRule(bitcoin.prize)}.` : ''}</>}
              </div>
            </div>
          )}
          <div className="spacer" />
          <div className="log">
            {(stats?.log ?? []).map((x) => (
              <div key={x.at + x.text} className={x.kind}>
                <span className="muted">{new Date(x.at).toLocaleTimeString()} </span>{x.text}
              </div>
            ))}
            {!stats?.log.length && <div>Shares, difficulty changes and challenge checks show up here.</div>}
          </div>
          <div className="spacer" />
          <div className="muted" style={{ fontSize: 12.5 }}>
            Rewards settle {every(launch.epochSeconds)} and are sent from the vault to your address right after. Track them on <Link to="/me">My rewards</Link>.
          </div>
        </div>
      </div>
    </section>
  );
}
