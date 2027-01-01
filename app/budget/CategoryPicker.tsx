'use client';

import { useEffect, useRef, useState } from 'react';
import { money } from '@/app/books/ui';
import { isBroadKey } from '@/lib/budget/storeKey';
import type { CategoryRow } from '@/lib/budget/types';
import { CatIcon, FOCUS, LINK, PRIMARY, QUIET, type Tools } from './look';

/** Money in can be income or a refund. Money out can never be income. */
export const usable = (cats: CategoryRow[], moneyOut: boolean) => cats.filter(c => !c.archived && !(moneyOut && c.kind === 'income'));

export function byGroup(cats: CategoryRow[]): [string, CategoryRow[]][] {
  const out = new Map<string, CategoryRow[]>();
  for (const c of [...cats].sort((a, b) => a.sort - b.sort)) out.set(c.groupName, [...(out.get(c.groupName) ?? []), c]);
  return [...out];
}

export function CategoryOptions({ cats }: { cats: CategoryRow[] }) {
  return byGroup(cats).map(([g, list]) => (
    <optgroup key={g} label={g}>{list.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>
  ));
}

type SplitOf = { txnId: number; cents: number; date: string; parts: { categoryId: number | null; cents: number; hidden?: boolean; date: string }[] };

/** Two to four parts of one charge. The last part can stay empty to take the rest. A hidden part counts nowhere, and each part counts on its own day. */
export function SplitForm({ txnId, cents, date, parts: now, tools, onDone, onBack }: SplitOf & { tools: Tools; onDone: () => void; onBack: () => void }) {
  const blank = { cat: String(now[0]?.categoryId ?? ''), amount: '', hidden: false, date };
  const [parts, setParts] = useState(now.length > 1 ? now.map(p => ({ cat: String(p.categoryId ?? ''), amount: (Math.abs(p.cents) / 100).toFixed(2), hidden: p.hidden ?? false, date: p.date })) : [blank, blank]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const cats = usable(tools.cats, cents < 0);
  const typed = parts.reduce((s, p) => s + (Number(p.amount) || 0) * 100, 0);
  const rest = Math.round(Math.abs(cents) - typed);
  const set = (i: number, p: Partial<(typeof parts)[number]>) => setParts(parts.map((x, j) => (j === i ? { ...x, ...p } : x)));

  async function save() {
    const bad = parts.some((p, i) => !p.cat || (p.amount.trim() === '' ? i < parts.length - 1 : !(Number(p.amount) > 0)));
    if (bad) return setErr('Pick a category and an amount for every part. Only the last part can be left empty to take the rest.');
    setBusy(true);
    const e = await tools.assign({ txnIds: [txnId], categoryId: null, parts: parts.map(p => ({ categoryId: Number(p.cat), amountCents: p.amount.trim() ? Math.round(Number(p.amount) * 100) : null, hidden: p.hidden, date: p.date || date })) });
    setBusy(false);
    if (e) setErr(e); else onDone();
  }

  return (
    <form className="space-y-3 p-4" onSubmit={e => { e.preventDefault(); save(); }}>
      <p className="text-sm text-gray-300">Split {money(Math.abs(cents))} into parts. Each part counts in the month of its date, and a hidden part counts nowhere.</p>
      {parts.map((p, i) => (
        <fieldset key={i} className="flex flex-wrap gap-2 border-t border-gray-800 pt-3">
          <select aria-label={`Category for part ${i + 1}`} className="input min-h-11 min-w-0 flex-[1_1_60%]" value={p.cat} onChange={e => set(i, { cat: e.target.value })}>
            <option value="">Category</option>
            <CategoryOptions cats={cats} />
          </select>
          <div className="w-24 shrink-0"><input aria-label={`Amount for part ${i + 1}`} inputMode="decimal" placeholder={i === parts.length - 1 && rest > 0 ? (rest / 100).toFixed(2) : '0.00'} className="input min-h-11" value={p.amount} onChange={e => set(i, { amount: e.target.value })} /></div>
          <input type="date" aria-label={`Date for part ${i + 1}`} className="input min-h-11 min-w-0 flex-[1_1_60%]" value={p.date} onChange={e => set(i, { date: e.target.value })} />
          <label className="flex min-h-11 w-24 shrink-0 items-center gap-2 text-sm text-gray-300"><input type="checkbox" aria-label={`Hide part ${i + 1}`} checked={p.hidden} onChange={e => set(i, { hidden: e.target.checked })} className="size-5 accent-blue-500" />Hide</label>
        </fieldset>
      ))}
      {rest < 0 && <p className="text-sm text-amber-300">The parts add up to {money(-rest)} more than the charge.</p>}
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <button disabled={busy} className={PRIMARY}>Save split</button>
        {parts.length < 4 && <button type="button" onClick={() => setParts([...parts, blank])} className={QUIET}>Add a part</button>}
        <button type="button" onClick={onBack} className={LINK}>Back</button>
      </div>
    </form>
  );
}

/**
 * The one way to choose a category: a sheet from the bottom on a phone, a small panel next to the button on a desktop.
 * `split` is the charge to offer a split for. `storeKey` offers "this store from now on".
 */
export function CategoryPicker({ anchor, title, value, moneyOut, storeKey, split, tools, choose, onClose }: {
  anchor: HTMLElement; title: string; value?: number | null; moneyOut: boolean; storeKey?: string; split?: SplitOf;
  tools: Tools; choose: (categoryId: number | null, always: boolean) => Promise<string | null>; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState('');
  const [always, setAlways] = useState(false);
  const [splitting, setSplitting] = useState((split?.parts.length ?? 0) > 1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [place] = useState(() => {
    if (innerWidth < 640) return undefined;
    const r = anchor.getBoundingClientRect(), w = 352, h = Math.min(480, innerHeight - 24);
    const below = r.bottom + 6 + h <= innerHeight - 12;
    return { width: w, maxHeight: h, left: Math.max(12, Math.min(r.left, innerWidth - w - 12)), top: below ? r.bottom + 6 : Math.max(12, Math.min(r.top - 6 - h, innerHeight - h - 12)), bottom: 'auto', right: 'auto' };
  });
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
  }, []);

  const want = q.trim().toLowerCase();
  const list = usable(tools.cats, moneyOut).filter(c => !want || `${c.name} ${c.groupName}`.toLowerCase().includes(want));

  async function pick(id: number | null) {
    if (busy) return;
    setBusy(true);
    const e = await choose(id, always && id != null);
    setBusy(false);
    if (e) setErr(e); else onClose();
  }

  return (
    <dialog
      ref={ref} aria-label={title} onClose={onClose} onClick={e => { if (e.target === ref.current) ref.current?.close(); }}
      className="fixed inset-x-0 bottom-0 top-auto m-0 max-h-[80dvh] w-full max-w-none overflow-hidden rounded-t-2xl border border-gray-700 bg-gray-900 p-0 text-gray-100 shadow-2xl backdrop:bg-black/50 sm:rounded-xl sm:backdrop:bg-black/20"
      style={place}
    >
      {splitting && split ? <SplitForm {...split} tools={tools} onDone={onClose} onBack={() => setSplitting(false)} /> : (
        <div className="flex max-h-[inherit] flex-col">
          <div className="space-y-3 border-b border-gray-800 p-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="min-w-0 truncate text-sm font-medium text-white">{title}</h2>
              <button onClick={() => ref.current?.close()} className={`-my-2 -mr-2 min-h-11 shrink-0 px-2 ${LINK}`}>Close</button>
            </div>
            <input type="search" autoFocus={!!place} aria-label="Find a category" placeholder="Find a category" className="input min-h-11" value={q} onChange={e => setQ(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && want && list.length) { e.preventDefault(); pick(list[0].id); } }} />
            {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            {!list.length && <p className="p-2 text-sm text-gray-400">No category matches. You can add one in Setup.</p>}
            {byGroup(list).map(([g, cats]) => (
              <section key={g} className="pb-2">
                <h3 className="px-2 pb-1 pt-2 text-xs text-gray-400">{g}</h3>
                {cats.map(c => (
                  <button key={c.id} disabled={busy} aria-pressed={c.id === value} onClick={() => pick(c.id)} className={`flex min-h-11 w-full items-center gap-3 rounded-md px-2 text-left text-sm hover:bg-gray-800 disabled:opacity-60 ${c.id === value ? 'bg-gray-800 text-white' : 'text-gray-100'} ${FOCUS}`}>
                    <CatIcon cat={c} small />
                    <span className="min-w-0 flex-1 truncate">{c.name}</span>
                    {c.id === value && <span className="text-xs text-gray-400">now</span>}
                  </button>
                ))}
              </section>
            ))}
          </div>
          {(storeKey || split || value != null) && (
            <div className="space-y-2 border-t border-gray-800 p-4 text-sm">
              {storeKey && (
                <label className="flex items-start gap-3">
                  <input type="checkbox" checked={always} onChange={e => setAlways(e.target.checked)} className="mt-0.5 size-5 accent-blue-500" />
                  <span>
                    Use it for this store from now on, and for its charges that have no category yet
                    {always && isBroadKey(storeKey) && <span className="mt-1 block text-amber-300">This is a big store that sells many kinds of things, so one category may not fit them all.</span>}
                  </span>
                </label>
              )}
              <div className="flex flex-wrap gap-x-5">
                {split && <button onClick={() => setSplitting(true)} className={`min-h-11 ${LINK}`}>Split this charge</button>}
                {value != null && <button disabled={busy} onClick={() => pick(null)} className={`min-h-11 ${LINK}`}>Remove the category</button>}
              </div>
            </div>
          )}
        </div>
      )}
    </dialog>
  );
}

/** The category of one charge, or of one part of it, as a button that opens the picker (the split, for a charge that has one). */
export function CategoryChip({ row, part, tools }: { row: { txnId: number; key: string; date: string; desc: string; countedCents: number; inBooks: boolean; parts: SplitOf['parts'] }; part?: SplitOf['parts'][number] | null; tools: Tools }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const shown = part ? [part] : row.parts, ids = [...new Set(shown.map(p => p.categoryId))], n = shown.length;
  const cat = ids.length === 1 ? tools.cats.find(c => c.id === ids[0]) ?? null : null;
  const label = ids.length > 1 ? `Split in ${n}` : `${cat?.name ?? 'No category'}${n > 1 ? `, split in ${n}` : ''}`;
  if (row.inBooks) return <span title="Set in Books" className="inline-flex min-h-11 max-w-full items-center gap-2 px-2 text-sm text-gray-300 sm:min-h-9"><CatIcon cat={cat} small /><span className="truncate">{label}, set in Books</span></span>;
  return (
    <>
      <button aria-haspopup="dialog" aria-label={`${label}. Change the category of ${row.desc}`} onClick={e => setAnchor(e.currentTarget)}
        className={`inline-flex min-h-11 max-w-full items-center gap-2 rounded-md border px-2 text-sm hover:border-gray-500 hover:bg-gray-800 sm:min-h-9 ${ids.length === 1 && !cat ? 'border-dashed border-gray-600 text-white' : 'border-gray-800 text-gray-200'} ${FOCUS}`}>
        <CatIcon cat={cat} small />
        <span className="truncate">{label}</span>
      </button>
      {anchor && (
        <CategoryPicker anchor={anchor} title={row.desc} value={cat?.id ?? null} moneyOut={row.countedCents < 0} storeKey={row.key} split={{ txnId: row.txnId, cents: row.countedCents, date: row.date, parts: row.parts }} tools={tools}
          choose={(categoryId, always) => tools.assign(always ? { txnIds: [row.txnId], key: row.key, categoryId, always } : { txnIds: [row.txnId], categoryId })}
          onClose={() => setAnchor(null)} />
      )}
    </>
  );
}
