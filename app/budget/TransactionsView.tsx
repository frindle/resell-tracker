'use client';

import { useEffect, useRef, useState } from 'react';
import { api, money } from '@/app/books/ui';
import type { TxnListRow, ViewProps } from '@/lib/budget/types';
import { CategoryChip, CategoryOptions, CategoryPicker } from './CategoryPicker';
import { LINK, monthName, plural, PRIMARY, type Tools } from './look';

const dayName = (d: string, today: string) => d === today ? 'Today' : new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });

/** Every charge of the month: find it, filter it, change its category, or change many at once. */
export default function TransactionsView({ month, today, tick, bump, tools }: ViewProps & { tools: Tools }) {
  const [got, setGot] = useState<{ month: string; rows: TxnListRow[] } | null>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');       // '' all, 'none' without a category, else a category id
  const [account, setAccount] = useState('');
  const [dir, setDir] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const all = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    api<{ rows: TxnListRow[] }>(`/api/budget/txns?month=${month}`).then(r => {
      if (!live) return;
      if (r.ok) { setGot({ month, rows: r.data.rows }); setErr(''); } else setErr(r.data.error ?? 'Could not load the charges.');
    });
    return () => { live = false; };
  }, [month, tick]);

  const rows = got?.rows ?? [];
  const want = q.trim().toLowerCase();
  const amount = want.replace(/[$,]/g, '');
  const shown = rows.filter(r =>
    (!want || r.desc.toLowerCase().includes(want) || (/^\d+(\.\d*)?$/.test(amount) && (Math.abs(r.countedCents) / 100).toFixed(2).startsWith(amount)))
    && (!cat || r.parts.some(p => (cat === 'none' ? p.categoryId == null : p.categoryId === Number(cat))))
    && (!account || r.accountName === account)
    && (!dir || (dir === 'out' ? r.countedCents < 0 : r.countedCents > 0)));
  // Only rows on screen can be changed, so a filter never leaves hidden rows selected.
  const chosen = shown.filter(r => picked.has(r.txnId));
  useEffect(() => { if (all.current) all.current.indeterminate = chosen.length > 0 && chosen.length < shown.length; });

  if (!got) return err ? <p role="alert" className="text-sm text-red-400">{err} <button onClick={bump} className={`min-h-11 ${LINK}`}>Try again</button></p> : <p className="text-sm text-gray-400">Loading charges...</p>;
  const days = new Map<string, TxnListRow[]>();
  for (const r of shown) days.set(r.date, [...(days.get(r.date) ?? []), r]);
  const flip = (id: number) => setPicked(s => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  const filtered = !!(want || cat || account || dir);
  const clear = () => { setQ(''); setCat(''); setAccount(''); setDir(''); };
  const accounts = [...new Set(rows.map(r => r.accountName))].sort();
  // Transfers and card payments are listed but stay out of the totals, as on the Month tab.
  const aside = new Set<number | null>(tools.cats.filter(c => c.kind === 'excluded').map(c => c.id));
  const parts = shown.flatMap(r => r.parts), counted = parts.filter(p => !aside.has(p.categoryId));
  const sum = (sign: number) => counted.reduce((s, p) => s + Math.max(0, sign * p.cents), 0);
  const box = 'size-5 accent-blue-500';

  return (
    <section className={`space-y-4 ${got.month !== month ? 'opacity-50' : ''}`}>
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-[minmax(0,1fr)_13rem_13rem_10rem]">
        <input type="search" aria-label="Search charges" placeholder="Search a store or amount" value={q} onChange={e => setQ(e.target.value)} className="input col-span-2 min-h-11 lg:col-span-1" />
        <select aria-label="Category" value={cat} onChange={e => setCat(e.target.value)} className="input min-h-11">
          <option value="">All categories</option><option value="none">No category yet</option>
          <CategoryOptions cats={tools.cats} />
        </select>
        {accounts.length > 1 && <select aria-label="Account" value={account} onChange={e => setAccount(e.target.value)} className="input min-h-11"><option value="">All accounts</option>{accounts.map(a => <option key={a}>{a}</option>)}</select>}
        <select aria-label="Money in or out" value={dir} onChange={e => setDir(e.target.value)} className={`input min-h-11 ${accounts.length > 1 ? 'col-span-2 lg:col-span-1' : ''}`}><option value="">In and out</option><option value="out">Money out</option><option value="in">Money in</option></select>
      </div>

      <div className="sticky top-0 z-10 flex min-h-14 flex-wrap items-center gap-x-4 gap-y-1 border-b border-gray-800 bg-gray-950 px-2 pb-2 sm:px-3 sm:pb-0">
        <label className="flex min-h-11 items-center gap-3 text-sm text-gray-300">
          <input ref={all} type="checkbox" disabled={!shown.length} checked={shown.length > 0 && chosen.length === shown.length} onChange={() => setPicked(new Set(chosen.length === shown.length ? [] : shown.map(r => r.txnId)))} className={box} />
          {chosen.length ? `${chosen.length} selected` : plural(shown.length, 'charge')}
        </label>
        {chosen.length ? (
          <>
            <button aria-haspopup="dialog" onClick={e => setAnchor(e.currentTarget)} className={PRIMARY}>Choose a category</button>
            <button onClick={() => setPicked(new Set())} className={`min-h-11 ${LINK}`}>Clear selection</button>
          </>
        ) : (
          <>
            <span className="text-sm tabular-nums text-gray-400">{money(sum(-1))} out, {money(sum(1))} in{counted.length < parts.length && `, ${plural(parts.length - counted.length, 'transfer')} not counted`}</span>
            {filtered && <button onClick={clear} className={`ml-auto min-h-11 ${LINK}`}>Clear filters</button>}
          </>
        )}
      </div>

      {[...days].map(([d, list]) => (
        <section key={d}>
          <h2 className="px-2 pb-1 text-sm text-gray-400 sm:px-3">{dayName(d, today)}</h2>
          <ul className="divide-y divide-gray-900">
            {list.map(r => (
              <li key={r.txnId} className={`grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-2 py-2 sm:px-3 md:grid-cols-[auto_minmax(0,1fr)_14rem_7rem] ${picked.has(r.txnId) ? 'bg-blue-950/40' : ''}`}>
                <label className="grid size-11 -translate-x-3 place-items-center sm:size-9 sm:-translate-x-2"><input type="checkbox" aria-label={`Select ${r.desc}, ${money(Math.abs(r.countedCents))}`} checked={picked.has(r.txnId)} onChange={() => flip(r.txnId)} className={box} /></label>
                <span className="-ml-3 min-w-0"><span className="block truncate text-base text-gray-100" title={r.desc}>{r.desc}</span><span className="hidden truncate text-sm text-gray-400 md:block">{r.accountName}</span></span>
                <span className={`text-right text-base tabular-nums md:order-last ${r.countedCents > 0 ? 'text-emerald-300' : 'text-gray-100'}`}>{r.countedCents > 0 ? '+' : ''}{money(Math.abs(r.countedCents))}</span>
                <span className="col-span-2 col-start-2 -ml-3 flex min-w-0 items-center gap-3 md:col-span-1 md:col-start-auto md:ml-0"><CategoryChip row={r} tools={tools} /><span className="truncate text-sm text-gray-400 md:hidden">{r.accountName}</span></span>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!shown.length && <p className="py-8 text-center text-sm text-gray-400">{filtered ? 'No charge matches these filters.' : `No charges in ${monthName(month)}.`}</p>}
      {rows.length === 500 && <p className="text-sm text-gray-400">Showing the newest 500 charges of the month.</p>}
      {anchor && chosen.length > 0 && (
        <CategoryPicker anchor={anchor} title={plural(chosen.length, 'charge')} moneyOut={chosen.some(r => r.countedCents < 0)} tools={tools} onClose={() => setAnchor(null)}
          choose={async categoryId => { const e = await tools.assign({ txnIds: chosen.map(r => r.txnId), categoryId }); if (!e) setPicked(new Set()); return e; }} />
      )}
    </section>
  );
}
