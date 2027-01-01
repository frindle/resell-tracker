'use client';

import { useEffect, useRef, useState } from 'react';
import { api, money } from '@/app/books/ui';
import { periodDays, type Period } from '@/lib/budget/period';
import type { TxnListRow, ViewProps } from '@/lib/budget/types';
import { CategoryChip, CategoryOptions, CategoryPicker } from './CategoryPicker';
import ChargeEditor from './ChargeEditor';
import { FOCUS, LINK, monthName, plural, PRIMARY, QUIET, type Tools } from './look';

/** What a charge counts for: a hidden part is left out. */
const own = (r: TxnListRow) => r.parts.reduce((s, p) => s + (p.hidden ? 0 : p.cents), 0);
type Part = TxnListRow['parts'][number];
const STEP = 200;
const dayName = (d: string, today: string) => d === today ? 'Today' : new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: d.slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric', timeZone: 'UTC' });

/** Every charge of the chosen days: find it, filter it, open it to change its store, day, note or share, or change many at once. */
export default function TransactionsView({ period, today, tick, bump, tools }: Omit<ViewProps, 'month'> & { period: Period; tools: Tools }) {
  const { from, to } = periodDays(period, today);
  const [got, setGot] = useState<{ from: string; to: string; rows: TxnListRow[] } | null>(null);
  const [many, setMany] = useState(STEP);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');       // '' all, 'none' without a category, else a category id
  const [account, setAccount] = useState('');
  const [dir, setDir] = useState('');
  const [rev, setRev] = useState('');       // '' all, 'no' not reviewed, 'yes' reviewed, 'hidden' only the hidden ones
  const [open, setOpen] = useState<TxnListRow | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const all = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    api<{ rows: TxnListRow[] }>(`/api/budget/txns?from=${from}&to=${to}&hidden=1`).then(r => {
      if (!live) return;
      if (r.ok) { setGot({ from, to, rows: r.data.rows }); setErr(''); } else setErr(r.data.error ?? 'Could not load the charges.');
    });
    return () => { live = false; };
  }, [from, to, tick]);

  const rows = got?.rows ?? [];
  const want = q.trim().toLowerCase();
  const amount = want.replace(/[$,]/g, '');
  // The parts of a charge that count in these days and fit the category filter.
  const here = (r: TxnListRow) => r.parts.filter(p => p.date >= got!.from && p.date <= got!.to && (!cat || (cat === 'none' ? p.categoryId == null : p.categoryId === Number(cat))));
  const shown = rows.filter(r =>
    (!want || `${r.desc} ${r.bankDesc} ${r.items ?? ''} ${r.note ?? ''}`.toLowerCase().includes(want) || (/^\d+(\.\d*)?$/.test(amount) && [r.countedCents, ...r.parts.map(p => p.cents)].some(c => (Math.abs(c) / 100).toFixed(2).startsWith(amount))))
    && here(r).length > 0
    && (!account || r.accountName === account)
    && (!rev || (rev === 'hidden' ? r.hidden || here(r).some(p => p.hidden) : !r.hidden && r.reviewed === (rev === 'yes')))
    && (!dir || (dir === 'out' ? r.countedCents < 0 : r.countedCents > 0)));
  // Only rows on screen can be changed, so a filter never leaves hidden rows selected.
  const seen = shown.slice(0, many);
  const chosen = seen.filter(r => picked.has(r.txnId));
  useEffect(() => { if (all.current) all.current.indeterminate = chosen.length > 0 && chosen.length < seen.length; });

  if (!got) return err ? <p role="alert" className="text-sm text-red-400">{err} <button onClick={bump} className={`min-h-11 ${LINK}`}>Try again</button></p> : <p className="text-sm text-gray-400">Loading charges...</p>;
  // A split charge is one line for each part, on the part's own day.
  const days = new Map<string, { r: TxnListRow; part: Part | null; key: string }[]>();
  for (const r of seen) for (const [i, p] of here(r).entries()) days.set(p.date, [...(days.get(p.date) ?? []), { r, part: r.parts.length > 1 ? p : null, key: `${r.txnId}-${i}` }]);
  const flip = (id: number) => setPicked(s => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  const filtered = !!(want || cat || account || dir || rev);
  const clear = () => { setQ(''); setCat(''); setAccount(''); setDir(''); setRev(''); };
  const toReview = chosen.some(r => !r.reviewed), toHide = chosen.some(r => !r.hidden);
  async function mark(change: { reviewed: boolean } | { hidden: boolean }) {
    const r = await api('/api/budget/txns', 'PATCH', { txnIds: chosen.map(c => c.txnId), ...change });
    if (!r.ok) return setErr(r.data.error ?? 'Could not save. Try again.');
    setPicked(new Set()); bump();
  }
  const accounts = [...new Set(rows.map(r => r.accountName))].sort();
  // Transfers, card payments and business are listed but stay out of the totals, as on the Month tab.
  const aside = new Set<number | null>(tools.cats.filter(c => c.kind === 'excluded').map(c => c.id));
  const parts = shown.flatMap(here), counted = shown.filter(r => !r.open && !r.hidden).flatMap(here).filter(p => !p.hidden && !aside.has(p.categoryId));
  const sum = (sign: number) => counted.reduce((s, p) => s + Math.max(0, sign * p.cents), 0);
  const box = 'size-5 accent-blue-500';

  return (
    <section className={`space-y-4 ${got.from !== from || got.to !== to ? 'opacity-50' : ''}`}>
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-[minmax(0,1fr)_12rem_12rem_9rem_10rem]">
        <input type="search" aria-label="Search charges" placeholder="Search a store, item, note or amount" value={q} onChange={e => setQ(e.target.value)} className="input col-span-2 min-h-11 lg:col-span-1" />
        <select aria-label="Category" value={cat} onChange={e => setCat(e.target.value)} className="input min-h-11">
          <option value="">All categories</option><option value="none">No category yet</option>
          <CategoryOptions cats={tools.cats} />
        </select>
        {accounts.length > 1 && <select aria-label="Account" value={account} onChange={e => setAccount(e.target.value)} className="input min-h-11"><option value="">All accounts</option>{accounts.map(a => <option key={a}>{a}</option>)}</select>}
        <select aria-label="Money in or out" value={dir} onChange={e => setDir(e.target.value)} className="input min-h-11"><option value="">In and out</option><option value="out">Money out</option><option value="in">Money in</option></select>
        <select aria-label="Reviewed or hidden" value={rev} onChange={e => setRev(e.target.value)} className={`input min-h-11 ${accounts.length > 1 ? '' : 'col-span-2 lg:col-span-1'}`}><option value="">Reviewed or not</option><option value="no">Not reviewed</option><option value="yes">Reviewed</option><option value="hidden">Hidden</option></select>
      </div>

      <div className="sticky top-0 z-10 flex min-h-14 flex-wrap items-center gap-x-4 gap-y-1 border-b border-gray-800 bg-gray-950 px-2 pb-2 sm:px-3 sm:pb-0">
        <label className="flex min-h-11 items-center gap-3 text-sm text-gray-300">
          <input ref={all} type="checkbox" disabled={!seen.length} checked={seen.length > 0 && chosen.length === seen.length} onChange={() => setPicked(new Set(chosen.length === seen.length ? [] : seen.map(r => r.txnId)))} className={box} />
          {chosen.length ? `${chosen.length} selected` : plural(shown.length, 'charge')}
        </label>
        {chosen.length ? (
          <>
            <button aria-haspopup="dialog" onClick={e => setAnchor(e.currentTarget)} className={PRIMARY}>Choose a category</button>
            <button onClick={() => mark({ reviewed: toReview })} className={QUIET}>{toReview ? 'Mark reviewed' : 'Mark not reviewed'}</button>
            <button onClick={() => mark({ hidden: toHide })} className={QUIET}>{toHide ? 'Hide' : 'Stop hiding'}</button>
            <button onClick={() => setPicked(new Set())} className={`min-h-11 ${LINK}`}>Clear selection</button>
          </>
        ) : (
          <>
            <span className="text-sm tabular-nums text-gray-400">{money(sum(-1))} out, {money(sum(1))} in{counted.length < parts.length && `, ${parts.length - counted.length} not counted`}</span>
            {filtered && <button onClick={clear} className={`ml-auto min-h-11 ${LINK}`}>Clear filters</button>}
          </>
        )}
      </div>

      {[...days].sort(([a], [b]) => b.localeCompare(a)).map(([d, list]) => (
        <section key={d}>
          <h2 className="px-2 pb-1 text-sm text-gray-400 sm:px-3">{dayName(d, today)}</h2>
          <ul className="divide-y divide-gray-900">
            {list.map(({ r, part, key }) => (
              <li key={key} className={`grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-2 py-2 sm:px-3 md:grid-cols-[auto_minmax(0,1fr)_14rem_7rem] ${picked.has(r.txnId) ? 'bg-blue-950/40' : ''}`}>
                <label className="grid size-11 -translate-x-3 place-items-center sm:size-9 sm:-translate-x-2"><input type="checkbox" aria-label={`Select ${r.desc}, ${money(Math.abs(r.countedCents))}`} checked={picked.has(r.txnId)} onChange={() => flip(r.txnId)} className={box} /></label>
                <span className="-ml-3 min-w-0">
                  <button aria-haspopup="dialog" onClick={() => setOpen(r)} title={r.desc} className={`block max-w-full truncate text-left text-base text-gray-100 hover:underline ${FOCUS}`}>{r.desc}</button>
                  {r.items && <span className="block truncate text-sm text-gray-300" title={r.items}>{r.items}</span>}
                  {r.open && <span className="block text-sm text-gray-400">{r.parts.some(p => p.categoryId != null) ? 'Not matched in Books yet' : 'Not counted until it has a category'}</span>}
                  {r.note && <span className="block truncate text-sm text-amber-200" title={r.note}>{r.note}</span>}
                  {(part || r.hidden || r.reviewed || Math.abs(r.amountCents) > Math.abs(own(r))) && <span className="block truncate text-sm text-gray-400">{[(r.hidden || part?.hidden) && 'Hidden, not counted', part ? `Part of ${money(Math.abs(r.amountCents))}` : Math.abs(r.amountCents) > Math.abs(own(r)) && `Your part of ${money(Math.abs(r.amountCents))}`, ...(part ? r.parts.filter(p => p.date.slice(0, 7) !== part.date.slice(0, 7)).map(p => `${money(Math.abs(p.cents))} in ${monthName(p.date.slice(0, 7))}`) : []), r.businessCents > 0 && `${money(r.businessCents)} is business in Books`, r.reviewed && 'Reviewed'].filter(Boolean).join(', ')}</span>}
                  <span className="hidden truncate text-sm text-gray-400 md:block">{r.accountName}</span>
                </span>
                <span className={`text-right text-base tabular-nums md:order-last ${r.hidden || part?.hidden ? 'text-gray-400' : r.countedCents > 0 ? 'text-emerald-300' : 'text-gray-100'}`}>{r.countedCents > 0 ? '+' : ''}{money(Math.abs(part?.cents ?? own(r)))}</span>
                <span className="col-span-2 col-start-2 -ml-3 flex min-w-0 items-center gap-3 md:col-span-1 md:col-start-auto md:ml-0"><CategoryChip row={r} part={part} tools={tools} /><span className="truncate text-sm text-gray-400 md:hidden">{r.accountName}</span></span>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!shown.length && <p className="py-8 text-center text-sm text-gray-400">{filtered ? 'No charge matches these filters.' : 'No charges in these days.'}</p>}
      {shown.length > many && <button onClick={() => setMany(many + STEP)} className={QUIET}>Show {Math.min(STEP, shown.length - many)} more of {shown.length}</button>}
      {rows.length === 5000 && <p className="text-sm text-gray-400">Only the newest 5,000 charges are listed.</p>}
      {open && <ChargeEditor row={open} today={today} tools={tools} onSaved={bump} onClose={() => setOpen(null)} />}
      {anchor && chosen.length > 0 && (
        <CategoryPicker anchor={anchor} title={plural(chosen.length, 'charge')} moneyOut={chosen.some(r => r.countedCents < 0)} tools={tools} onClose={() => setAnchor(null)}
          choose={async categoryId => { const e = await tools.assign({ txnIds: chosen.map(r => r.txnId), categoryId }); if (!e) setPicked(new Set()); return e; }} />
      )}
    </section>
  );
}
