'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { BooksShell } from '../books/ui';
import { REASON_LABEL, usd, type MoneyCell, type MoneyItem, type MoneyReason, type MoneyReport } from '@/lib/moneyMissing';

type Item = MoneyItem & { orderNumber: string | null };
type Closed = Item & { closedAs: 'settled' | 'written_off' };
type Data = { items: Item[]; closed: Closed[]; report: MoneyReport; failed: string[] };
type Filter = { reason: MoneyReason; group: string | null } | null;

const PAGE = 100;
const day = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const daysTo = (ymd: string) => Math.ceil((Date.parse(`${ymd}T23:59:59`) - Date.now()) / 86_400_000);
const ageText = (n: number) => (n === 1 ? '1 day' : `${n.toLocaleString('en-US')} days`);
const unknownText = (c: MoneyCell) => (c.unknown ? `${c.unknown} with no amount` : '');

function Deadline({ ymd }: { ymd: string }) {
  const left = daysTo(ymd);
  const tone = left < 0 ? 'text-gray-400 border-gray-700' : left <= 3 ? 'text-red-300 border-red-800 bg-red-950/60' : 'text-amber-300 border-amber-800 bg-amber-950/40';
  return <span title="Estimated: 14 days after the payment" className={`whitespace-nowrap rounded border px-1.5 py-0.5 text-xs ${tone}`}>{left < 0 ? `Claim window likely closed ${day(ymd)}` : `Claim by about ${day(ymd)}`}</span>;
}

export default function MoneyMissingPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Filter>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/money-missing');
      if (!r.ok) throw new Error(`the server answered ${r.status}`);
      setData(await r.json() as Data); setError('');
    } catch (e) { setError(`Could not load the list: ${e instanceof Error ? e.message : String(e)}`); }
  }, []);
  useEffect(() => { void (async () => { await load(); })(); }, [load]);

  const shown = useMemo(() => (data?.items ?? []).filter(i => !filter || (i.reason === filter.reason && (filter.group == null || i.group === filter.group))), [data, filter]);
  const chosen = shown.filter(i => picked.has(i.key));
  const choose = (f: Filter) => { setFilter(cur => (cur && f && cur.reason === f.reason && cur.group === f.group ? null : f)); setPicked(new Set()); setLimit(PAGE); };
  const toggle = (key: string) => setPicked(cur => { const n = new Set(cur); if (!n.delete(key)) n.add(key); return n; });

  async function post(url: string, body: unknown) {
    setBusy(true);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`the server answered ${r.status}`);
      setPicked(new Set());
      await load();
    } catch (e) { setError(`Not saved: ${e instanceof Error ? e.message : String(e)}`); }
    setBusy(false);
  }
  const close = (as: Closed['closedAs']) => post('/api/money-missing/close', { keys: chosen.map(i => i.key), as });

  if (!data) return <BooksShell title="Money missing"><p className={error ? 'text-red-400' : 'text-gray-500'}>{error || 'Checking every order…'}</p></BooksShell>;
  const { report } = data;
  return (
    <BooksShell title="Money missing">
      <p className="text-gray-400 text-sm max-w-2xl">Everything still owed to you, over all your orders. An item leaves when it is paid, or when you mark it settled or written off.</p>
      {error && <p role="alert" className="text-red-400 text-sm">{error}</p>}
      {data.failed.length > 0 && <p role="alert" className="rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-200">Some checks could not run, so the list may be short: {data.failed.join(', ')}.</p>}

      {data.items.length === 0 ? <p className="text-gray-300">Nothing is missing.</p> : (
        <>
          <section aria-labelledby="totals" className="space-y-3">
            <div>
              <h2 id="totals" className="text-sm text-gray-400">Outstanding</h2>
              <p className="text-3xl font-semibold tabular-nums">{usd(report.total.cents)}</p>
              <p className="text-sm text-gray-400">
                {report.total.count} item{report.total.count === 1 ? '' : 's'}, the oldest {ageText(report.oldestDays)}{report.total.unknown ? `. ${unknownText(report.total)}, not in the total` : ''}.
              </p>
            </div>
            <table className="w-full max-w-2xl text-sm">
              <thead><tr className="text-left text-xs text-gray-500"><th className="py-1 font-normal">Reason and who owes it</th><th className="py-1 pl-3 text-right font-normal">Items</th><th className="py-1 pl-3 text-right font-normal">Amount</th></tr></thead>
              {report.byReason.map(r => (
                <tbody key={r.reason} className="border-t border-gray-800">
                  {[{ group: null as string | null, cell: r.total }, ...r.groups].map(g => {
                    const on = filter?.reason === r.reason && filter.group === g.group;
                    return (
                      <tr key={g.group ?? ''} className={on ? 'bg-gray-800' : ''}>
                        <td className="py-1.5">
                          <button onClick={() => choose({ reason: r.reason, group: g.group })} aria-pressed={on} className={`text-left hover:underline ${g.group == null ? 'font-medium' : 'pl-4 text-gray-400'}`}>{g.group ?? r.label}</button>
                        </td>
                        <td className={`py-1.5 pl-3 text-right tabular-nums ${g.group == null ? '' : 'text-gray-400'}`}>{g.cell.count}</td>
                        <td className={`py-1.5 pl-3 text-right tabular-nums ${g.group == null ? 'font-medium' : 'text-gray-400'}`}>{g.cell.unknown === g.cell.count ? 'unknown' : usd(g.cell.cents)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              ))}
            </table>
          </section>

          <section aria-labelledby="items" className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <h2 id="items" className="text-lg font-semibold">{filter ? `${REASON_LABEL[filter.reason]}${filter.group ? `, ${filter.group}` : ''}` : 'All items'}</h2>
              {filter && <button onClick={() => choose(null)} className="text-sm text-gray-400 underline hover:text-white">Show all</button>}
              <label className="flex items-center gap-2 text-sm text-gray-400">
                <input type="checkbox" checked={shown.length > 0 && chosen.length === shown.length} onChange={e => setPicked(e.target.checked ? new Set(shown.map(i => i.key)) : new Set())} />
                Select all {shown.length}
              </label>
            </div>
            <ul className="divide-y divide-gray-800 border-y border-gray-800">
              {shown.slice(0, limit).map(i => (
                <li key={i.key} className="flex gap-3 py-3">
                  <input type="checkbox" className="mt-1.5 h-4 w-4 shrink-0 self-start" checked={picked.has(i.key)} onChange={() => toggle(i.key)} aria-label={`Select ${REASON_LABEL[i.reason]}, ${i.group}`} />
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-medium">{i.group}</span>
                      <span className="text-sm text-gray-300">{REASON_LABEL[i.reason]}</span>
                      {i.deadline && <Deadline ymd={i.deadline} />}
                    </p>
                    <p className="mt-0.5 text-sm text-gray-400 break-words whitespace-pre-line">{i.detail}</p>
                    <p className="mt-0.5 text-xs text-gray-500">
                      {i.orderId != null && <><Link href={`/orders/${i.orderId}`} className="text-blue-400 hover:underline">Order {i.orderNumber || `#${i.orderId}`}</Link>, </>}
                      {ageText(i.ageDays)} old
                    </p>
                  </div>
                  <p className="shrink-0 text-right font-medium tabular-nums">{i.amountCents == null ? <span className="text-sm font-normal text-gray-400">unknown</span> : usd(i.amountCents)}</p>
                </li>
              ))}
            </ul>
            {shown.length > limit && <button onClick={() => setLimit(n => n + PAGE)} className="text-sm text-gray-300 underline">Show {Math.min(PAGE, shown.length - limit)} more of {shown.length - limit}</button>}
          </section>
        </>
      )}

      {data.closed.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm text-gray-400">Closed by you, still unpaid: {data.closed.length}</summary>
          <ul className="mt-2 divide-y divide-gray-800 border-y border-gray-800 text-sm">
            {data.closed.map(i => (
              <li key={i.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <span className="text-gray-300">{i.group}</span>
                <span className="text-gray-500">{REASON_LABEL[i.reason]}, {i.closedAs === 'settled' ? 'settled' : 'written off'}</span>
                {i.orderId != null && <Link href={`/orders/${i.orderId}`} className="text-blue-400 hover:underline">Order {i.orderNumber || `#${i.orderId}`}</Link>}
                <span className="ml-auto tabular-nums">{i.amountCents == null ? 'unknown' : usd(i.amountCents)}</span>
                <button disabled={busy} onClick={() => post('/api/money-missing/reopen', { keys: [i.key] })} className="text-gray-300 underline hover:text-white disabled:opacity-40">Put back</button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {chosen.length > 0 && (
        <div className="sticky bottom-3 z-10 flex flex-wrap items-center gap-3 rounded-lg border border-gray-700 bg-gray-900 px-4 py-3 shadow-xl">
          <p className="text-sm">{chosen.length} selected, {usd(chosen.reduce((s, i) => s + (i.amountCents ?? 0), 0))}</p>
          <button disabled={busy} onClick={() => close('settled')} className="rounded-md bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-500 disabled:opacity-40">Mark settled</button>
          <button disabled={busy} onClick={() => close('written_off')} className="rounded-md border border-gray-700 bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-40">Write off</button>
          <p className="w-full text-xs text-gray-500">This only takes them off this list. Orders and books stay as they are, and nothing is sent to anyone.</p>
        </div>
      )}
    </BooksShell>
  );
}
