// The Bitcoin ticket: what every share is also aimed at, how far away it is, and the rule if it ever hits.
// The odds are stated as plainly as the prize, because a win is not something anyone should expect.

import { usePoll } from '../hooks.ts';
import { hashrate, longTime, short } from '../format.ts';
import type { Bitcoin } from '../api.ts';

/** Seconds a block would be expected to take at this hashrate. */
export const blockSeconds = (btc: Pick<Bitcoin, 'difficulty'>, rate: number) => (btc.difficulty && rate > 0 ? (btc.difficulty * 2 ** 32) / rate : Infinity);

export function prizeRule(p: Bitcoin['prize']): string {
  const parts = [
    p.finder ? `${p.finder}% to the miner who found it` : '',
    p.miners ? `${p.miners}% shared by everyone mining that coin in the same round, by work` : '',
    p.platform ? `${p.platform}% to Ingot` : '',
  ].filter(Boolean);
  return parts.join(', ');
}

export function BitcoinTicket({ poolHashrate }: { poolHashrate: number }) {
  const { data: btc } = usePoll<Bitcoin>('/api/bitcoin', 30_000);
  if (!btc?.enabled) return null;
  const need = btc.needBits ?? 0;
  return (
    <section>
      <div className="section-title">
        <h2>Every share is a Bitcoin ticket</h2>
        <span className="kicker">{btc.connected ? `Mining Bitcoin block ${btc.height!.toLocaleString()}` : 'Waiting for the next Bitcoin job'}</span>
      </div>
      <div className="panel flush">
        <div className="ticket-lede">
          <p>
            Your browser hashes a real Bitcoin block header, so the work that earns a coin is also a genuine attempt at the
            current Bitcoin block. Bitcoin and Ingot use the same hash, so the ticket costs you nothing extra.
          </p>
          <p className="muted">
            {btc.connected ? (
              <>
                The honest odds: the Bitcoin network does about {hashrate(btc.networkHashrate ?? 0)}.{' '}
                {poolHashrate > 0
                  ? `All Ingot miners together are doing ${hashrate(poolHashrate)}, which would find a block about once every ${longTime(blockSeconds(btc, poolHashrate))}.`
                  : `A laptop doing 10 MH/s would find a block about once every ${longTime(blockSeconds(btc, 10e6))}.`}{' '}
                Treat it as a ticket, never as income.
              </>
            ) : 'Mining carries on with Ingot\'s own puzzle until the Bitcoin job feed is back.'}
          </p>
        </div>
        <div className="cells c4">
          <div><div className="k">Block reward</div><div className="v">{btc.rewardBtc ?? '—'} BTC</div><div className="s">plus that block's fees</div></div>
          <div><div className="k">Zero bits needed</div><div className="v">{need || '—'}</div><div className="s">each bit is twice as hard</div></div>
          <div><div className="k">Bitcoin network</div><div className="v">{btc.networkHashrate ? hashrate(btc.networkHashrate) : '—'}</div><div className="s">one block every ~10 minutes</div></div>
          <div><div className="k">Blocks found here</div><div className="v">{btc.blocksFound}</div><div className="s">written to the signed ledger</div></div>
        </div>
        <div className="cells c2 ticket-foot">
          <div>
            <div className="k">Closest calls</div>
            {btc.closest.length ? (
              <div className="closest">
                {btc.closest.map((c, i) => (
                  <div key={c.address} className="close-row" title={c.hash}>
                    <span className="muted">{i + 1}</span>
                    <span className="mono">{short(c.address, 4)}</span>
                    <span className="meter"><i style={{ width: `${need ? Math.min(100, (c.bits / need) * 100) : 0}%` }} /></span>
                    <span className="mono">{c.bits}{need ? ` / ${need}` : ''} bits</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted" style={{ margin: '10px 0 0', fontSize: 14 }}>Nobody has mined a Bitcoin header here yet. The best hash of each miner shows up here.</p>
            )}
          </div>
          <div>
            <div className="k">If a block is ever found</div>
            <p style={{ margin: '10px 0 0', fontSize: 14, color: 'var(--text-2)' }}>
              {prizeRule(btc.prize).replace(/^./, (c) => c.toUpperCase())}. The find is written to the signed ledger the moment it happens.
            </p>
            <p className="muted" style={{ margin: '8px 0 0', fontSize: 13 }}>
              Blocks are built by a solo mining pool, which pays one Bitcoin address held by Ingot after any pool fee. Ingot then
              pays the prize out by hand, so this part rests on Ingot's word, not on code.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
