'use client';

import { useEffect, useState } from 'react';
import { api, money, nice } from '@/app/books/ui';
import type { ReviewGroup, ReviewPayload, ViewProps } from '@/lib/budget/types';
import { CategoryPicker } from './CategoryPicker';
import { Charges } from './CategoryRows';
import { CatIcon, dollars, FOCUS, LINK, plural, QUIET, shortDay, type Tools } from './look';

const CHIP = `inline-flex min-h-11 max-w-full items-center gap-2 rounded-md border px-3 text-sm hover:border-gray-500 hover:bg-gray-800 disabled:opacity-50 sm:min-h-9 ${FOCUS}`;

/** One store: its charges so far, and one tap to give all of them a category. */
function Store({ g, hints, today, tick, tools }: { g: ReviewGroup; hints: number[]; today: string; tick: number; tools: Tools }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [always, setAlways] = useState(false);
  const [err, setErr] = useState('');
  const find = (id?: number) => tools.cats.find(c => c.id === id && !c.archived);
  // A renamed category keeps its old name as an alias.
  const named = (n: string) => tools.cats.find(c => !c.archived && (c.name.toLowerCase() === n || c.aliases.includes(n)));
  const transfers = [named('transfers')].find(c => c?.kind === 'excluded');
  const marks = transfers ? g.txnIds.filter(id => hints.includes(id)) : [];
  // Nothing sorted yet means no ranking, so offer the everyday ones.
  const usual = (g.inCents > g.outCents ? ['pay', 'other income'] : ['groceries', 'dining out', 'shopping', 'fuel']).map(n => named(n)?.id);
  const chips = [...new Set([g.suggest?.categoryId, ...g.chips, ...usual])].map(find).filter(c => c != null).slice(0, 4);
  const choose = (categoryId: number | null) => tools.assign({ key: g.key, categoryId, always: always && categoryId != null });
  async function run(work: Promise<string | null>) {
    setBusy(true);
    setErr((await work) ?? '');
    setBusy(false);
  }
  const days = g.firstDate === g.lastDate ? shortDay(g.lastDate, today) : `${shortDay(g.firstDate, today)} to ${shortDay(g.lastDate, today)}`;
  const amounts = [g.outCents > 0 && `${money(g.outCents)} out`, g.inCents > 0 && `${money(g.inCents)} in`].filter(Boolean).join(', ');
  const best = g.suggest && find(g.suggest.categoryId);
  return (
    <li className="space-y-3 py-3 sm:py-4">
      <div className="grid gap-x-6 gap-y-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] md:items-start">
        <div className="min-w-0">
          <p className="flex items-baseline justify-between gap-4 text-base text-white"><span className="truncate" title={g.sample}>{nice(g.sample)}</span><span className="shrink-0 tabular-nums">{amounts}</span></p>
          <div className="flex items-center justify-between gap-4 text-sm text-gray-400">
            <span>{plural(g.count, 'charge')}, {days}</span>
            <button aria-expanded={open} onClick={() => setOpen(!open)} className={`min-h-11 shrink-0 sm:min-h-8 ${LINK}`}>{open ? 'Hide the charges' : g.count === 1 ? 'See or split it' : 'Sort one by one'}</button>
          </div>
          <p className="truncate text-sm text-gray-400" title={g.accounts.join(', ')}>{g.accounts.join(', ')}</p>
          {g.paidCents > g.outCents && <p className="text-sm text-gray-400">Already split: this is your part of {money(g.paidCents)}. The rest is matched to orders in Books.</p>}
        </div>
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap gap-2">
            {chips.map((c, i) => (
              <button key={c.id} disabled={busy} onClick={() => run(choose(c.id))} className={`${CHIP} ${best && i === 0 ? 'border-blue-500 bg-blue-950/50 text-white' : 'border-gray-700 text-gray-100'}`}>
                <CatIcon cat={c} small /><span className="truncate">{c.name}</span>
              </button>
            ))}
            {g.looksLikeTransfer && transfers && !chips.includes(transfers) && <button disabled={busy} onClick={() => run(choose(transfers.id))} className={`${CHIP} border-gray-700 text-gray-100`}><CatIcon cat={transfers} small />Not counted</button>}
            <button disabled={busy} aria-haspopup="dialog" onClick={e => setAnchor(e.currentTarget)} className={`${CHIP} border-dashed border-gray-600 text-gray-100`}>{chips.length ? 'Other category' : 'Choose a category'}</button>
          </div>
          <label className="flex min-h-11 items-center gap-3 text-sm text-gray-300 sm:min-h-8"><input type="checkbox" checked={always} onChange={e => setAlways(e.target.checked)} className="size-5 accent-blue-500" />Also sort new charges from this store this way</label>
          {best && <p className="text-sm text-gray-400">{Math.round(g.suggest!.share * 100)}% of the charges you sorted from this store are in {best.name}.</p>}
          {g.broad && <p className="text-sm text-amber-300">This store sells many kinds of things. A choice here covers every charge from it, so you may want to sort them one by one.</p>}
          {marks.length > 0 && marks.length < g.count && <button disabled={busy} onClick={() => run(tools.assign({ txnIds: marks, categoryId: transfers!.id }))} className={`min-h-11 sm:min-h-8 ${LINK}`}>{marks.length === 1 ? 'Mark 1 as a transfer' : `Mark ${marks.length} as transfers`}</button>}
          {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
        </div>
      </div>
      {open && <div className="rounded-lg bg-gray-900 px-3 py-1"><Charges query={`uncategorised=1&key=${encodeURIComponent(g.key)}`} categoryId={null} ctx={{ today, tick, tools }} /></div>}
      {anchor && <CategoryPicker anchor={anchor} title={nice(g.sample)} moneyOut={g.inCents === 0} tools={tools} choose={choose} onClose={() => setAnchor(null)} />}
    </li>
  );
}

export default function ReviewView({ month, today, tick, bump, tools }: ViewProps & { tools: Tools }) {
  const [data, setData] = useState<ReviewPayload | null>(null);
  const [auto, setAuto] = useState(0);
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    api<ReviewPayload>('/api/budget/review?limit=100').then(r => {
      if (!live) return;
      if (r.ok) { setData(r.data); setErr(''); } else setErr(r.data.error ?? 'Could not load the review list.');
    });
    api<{ autoSortedCount?: number }>(`/api/budget/month?month=${month}`).then(r => { if (live) setAuto(r.ok ? r.data.autoSortedCount ?? 0 : 0); });
    return () => { live = false; };
  }, [month, tick]);
  async function undoAuto() {
    const r = await api('/api/budget/assign/undo-auto', 'POST', {});
    if (r.ok) bump(); else setErr(r.data.error ?? 'Could not undo. Try again.');
  }

  const problem = err && <p role="alert" className="text-sm text-red-400">{err} <button onClick={bump} className={`min-h-11 ${LINK}`}>Try again</button></p>;
  if (!data) return problem || <p className="text-sm text-gray-400">Loading...</p>;
  const autoNote = auto > 0 && <p className="text-sm text-gray-400">Auto-sorted {plural(auto, 'charge')} this month. <button onClick={undoAuto} className={`min-h-11 ${LINK}`}>Undo auto-sort</button></p>;
  if (!data.groups.length) {
    return (
      <div className="space-y-2 py-10 text-center">
        {problem}
        <h2 className="text-lg font-medium text-white">Everything has a category</h2>
        <p className="text-sm text-gray-400">New charges show up here after the next sync.</p>
        {autoNote}
      </div>
    );
  }
  const want = q.trim().toLowerCase();
  const list = data.groups.filter(g => !want || `${g.sample} ${g.key}`.toLowerCase().includes(want));
  const waiting = [data.uncategorisedOutCents > 0 && `${dollars(data.uncategorisedOutCents)} out`, data.uncategorisedInCents > 0 && `${dollars(data.uncategorisedInCents)} in`].filter(Boolean).join(' and ');
  return (
    <section className="space-y-3">
      {problem}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-medium text-white">{plural(data.totalGroups, 'store')} to sort</h2>
          <p className="text-sm text-gray-400">{waiting ? `${waiting} have no category yet. ` : ''}A pick sorts the charges listed here. New ones follow only if you tick the box.</p>
        </div>
        {data.groups.length > 8 && <input type="search" aria-label="Find a store" placeholder="Find a store" value={q} onChange={e => setQ(e.target.value)} className="input min-h-11 sm:w-64!" />}
      </div>
      {autoNote}
      <ul className="divide-y divide-gray-800 border-y border-gray-800">
        {list.map(g => <Store key={g.key} g={g} hints={data.hintTxnIds} today={today} tick={tick} tools={tools} />)}
      </ul>
      {!list.length && <p className="text-sm text-gray-400">No store matches. <button onClick={() => setQ('')} className={`${QUIET} ml-2`}>Show all</button></p>}
      {data.totalGroups > data.groups.length && <p className="text-sm text-gray-400">Showing the first {data.groups.length}. The rest follow as you sort these.</p>}
    </section>
  );
}
