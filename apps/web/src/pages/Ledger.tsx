import { useEffect, useMemo, useState } from 'react';
import { api, getMeta, type Meta } from '../api.ts';
import { verifyChain, type LedgerEntry } from '../../../server/src/ledger.ts';
import { b64 } from '../../../../packages/pq/src/index.ts';
import { ago, short, tokens } from '../format.ts';
import { feePercent, quoteOf } from '../../../../packages/coin/src/quotes.ts';

type Filter = 'all' | 'launch' | 'buyback' | 'epoch' | 'release';
const FILTERS: [Filter, string][] = [['all', 'All'], ['launch', 'Launches'], ['buyback', 'Buybacks'], ['epoch', 'Epochs'], ['release', 'Releases']];
const group = (kind: string) => kind.split('.')[0] as Filter;

/** One plain sentence per entry; the raw signed body is one click away. */
function describe(e: LedgerEntry): { what: string; sub: string; tone?: 'gold' | 'green' | 'red' } {
  const b = (e.body ?? {}) as Record<string, any>;
  const coin = b.launchId ?? b.id ?? '';
  switch (e.kind) {
    case 'launch.live':
      return { what: `${b.name ?? coin} went live`, sub: `$${b.symbol ?? '?'} · paired with ${quoteOf(b.quoteMint).symbol} · ${feePercent(b.creatorFeeBps ?? 100)} fee`, tone: 'green' };
    case 'buyback':
      return { what: `Bought back ${tokens(b.tokensOut ?? 0)} for ${tokens(b.quoteIn ?? 0, quoteOf(b.quoteMint).decimals, quoteOf(b.quoteMint).key === 'sol' ? 4 : 6)} ${quoteOf(b.quoteMint).symbol}`, sub: coin, tone: 'gold' };
    case 'epoch':
      return b.miners
        ? { what: `Epoch ${b.epoch} closed: ${tokens(b.reward ?? 0)} to ${b.recipients} miner${b.recipients === 1 ? '' : 's'}`, sub: coin }
        : { what: `Epoch ${b.epoch} closed with no miners`, sub: coin };
    case 'release.proposed':
      return { what: `Release proposed: ${tokens(b.total ?? 0)} to ${b.recipients} address${b.recipients === 1 ? '' : 'es'}`, sub: `${coin} · epoch ${b.epoch} · signed by the server` };
    case 'release.approved':
      return { what: 'Release approved by both keys', sub: `${b.threshold ?? '2-of-2'} · guardian ${b.guardian ?? ''}`, tone: 'green' };
    case 'release.rejected':
      return { what: 'Release rejected by the guardian', sub: String(b.reason ?? ''), tone: 'red' };
    case 'release.paid':
      return { what: `Release paid in ${b.txs?.length ?? 0} transaction${b.txs?.length === 1 ? '' : 's'}`, sub: `${coin} · epoch ${b.epoch}${b.remaining ? ` · ${b.remaining} still to pay` : ''}`, tone: 'green' };
    case 'bitcoin.block':
      return { what: `Bitcoin block ${Number(b.height ?? 0).toLocaleString()} found by ${String(b.address ?? '').slice(0, 4)}…${String(b.address ?? '').slice(-4)}`, sub: `${coin} · epoch ${b.epoch} · ${b.hash ?? ''}${b.accepted ? '' : ' · the pool did not confirm it'}`, tone: 'gold' };
    default:
      return { what: e.kind, sub: coin };
  }
}

export function Ledger() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [entries, setEntries] = useState<LedgerEntry[] | null>(null);
  const [result, setResult] = useState<{ ok: boolean; reason?: string; seq?: number; count?: number; ms: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [showEmpty, setShowEmpty] = useState(false);

  async function load() {
    setErr(null);
    setResult(null);
    try {
      const [m, all] = await Promise.all([getMeta(), api<LedgerEntry[]>('/api/ledger?after=0')]);
      setMeta(m);
      setEntries(all);
      // verify every hash link and every ML-DSA-87 signature locally, in this tab
      const t0 = performance.now();
      const r = verifyChain(all, b64.dec(m.pq.ledger.publicKey));
      setResult({ ...r, ms: performance.now() - t0 } as any);
    } catch (e: any) {
      setErr(e.message);
    }
  }
  useEffect(() => {
    load();
  }, []);

  const isEmptyEpoch = (e: LedgerEntry) => e.kind === 'epoch' && !(e.body as any)?.miners;
  const { shown, hidden } = useMemo(() => {
    const matching = [...(entries ?? [])].reverse().filter((e) => filter === 'all' || group(e.kind) === filter);
    const visible = showEmpty ? matching : matching.filter((e) => !isEmptyEpoch(e));
    return { shown: visible, hidden: matching.length - visible.length };
  }, [entries, filter, showEmpty]);

  const state = result ? (result.ok ? 'ok' : 'bad') : err ? 'bad' : '';
  const head = entries?.[entries.length - 1];

  return (
    <div className="wrap">
      <div className="page-head">
        <span className="eyebrow">Public ledger</span>
        <h1 className="page-title">Every buyback, epoch and release</h1>
        <p className="lede">
          Each entry is chained to the one before it with SHA3-256 and signed with ML-DSA-87. Your browser just downloaded the
          whole chain and checked it, so nobody can rewrite history without it showing here.
        </p>
      </div>

      <div className="panel flush">
        <div className={'verify ' + state}>
          <div className="mark" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              {state === 'bad' ? <path d="M6 6l8 8M14 6l-8 8" /> : state === 'ok' ? <path d="M4.5 10.5l3.5 3.5 7.5-8" /> : <path d="M10 5v5l3 2" />}
            </svg>
          </div>
          <div>
            <div className="t">{result ? (result.ok ? 'Chain verified' : 'Chain is broken') : err ? "Couldn't load the ledger" : 'Checking the chain…'}</div>
            <div className="d">
              {result
                ? result.ok
                  ? `${result.count} entries · every link and signature checked in this tab in ${result.ms.toFixed(0)} ms`
                  : `Entry ${result.seq}: ${result.reason}`
                : err ?? 'Downloading entries and checking signatures'}
            </div>
          </div>
          <button className="btn sm" onClick={load}>Check again</button>
        </div>
        <div className="cells c3">
          <div><div className="k">Ledger key · {meta?.pq.ledger.alg ?? 'ML-DSA-87'}</div><div className="v sm">{meta?.pq.ledger.fingerprint ?? '…'}</div><div className="s">signs every entry</div></div>
          <div><div className="k">Guardian key · {meta?.pq.guardian.alg ?? 'ML-DSA-87'}</div><div className="v sm">{meta?.pq.guardian.fingerprint ?? '…'}</div><div className="s">co-signs every vault release</div></div>
          <div><div className="k">Chain head · SHA3-256</div><div className="v sm">{head ? short(head.hash, 8) : '…'}</div><div className="s">{head ? `entry #${head.seq} · ${ago(head.at)}` : ' '}</div></div>
        </div>
      </div>

      <section>
        <div className="panel flush">
          <div className="panel-head">
            <div className="seg" role="tablist" aria-label="Filter entries">
              {FILTERS.map(([k, label]) => (
                <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>{label}</button>
              ))}
            </div>
            {(hidden > 0 || showEmpty) && (
              <button className="btn sm" onClick={() => setShowEmpty(!showEmpty)}>
                {showEmpty ? 'Hide empty epochs' : `Show ${hidden} empty epoch${hidden === 1 ? '' : 's'}`}
              </button>
            )}
          </div>
          {!entries ? (
            <div className="panel-empty">{err ? 'Nothing to show.' : 'Loading…'}</div>
          ) : shown.length === 0 ? (
            <div className="panel-empty"><b>No entries here yet</b>{hidden > 0 ? 'Only epochs that closed with no miners so far.' : 'They appear as soon as something happens on a launch.'}</div>
          ) : (
            shown.map((e) => {
              const d = describe(e);
              return (
                <details className="entry" key={e.seq}>
                  <summary>
                    <span className="seq">#{e.seq}</span>
                    <span style={{ minWidth: 0 }}>
                      <div className="what">{d.what}</div>
                      <div className="sub"><span className={'chip ' + (d.tone ?? '')}>{e.kind}</span>{d.sub}</div>
                    </span>
                    <span className="when">{ago(e.at)}</span>
                    <svg className="caret" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 3l4 4-4 4" /></svg>
                  </summary>
                  <div className="raw">
                    <pre>{JSON.stringify(e.body, null, 2)}</pre>
                    <div className="kv"><span className="k">Hash</span><span className="v">{e.hash}</span></div>
                    <div className="kv"><span className="k">Previous</span><span className="v">{e.prevHash}</span></div>
                    <div className="kv"><span className="k">Signature</span><span className="v">{e.signed.alg} · signer {e.signed.signer}</span></div>
                  </div>
                </details>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
