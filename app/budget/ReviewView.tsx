'use client';
import { useCallback, useEffect, useState } from 'react';
import { api, money } from '@/app/books/ui';
import type { AssignResult, CategoryRow, ReviewGroup, ReviewPayload, UndoToken, ViewProps } from '@/lib/budget/types';

const BTN = 'min-h-11 rounded-md px-3 py-1.5 text-sm focus-visible:outline-2 outline-blue-400 motion-reduce:transition-none';
const shortDay = (d: string, today: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' as const }), timeZone: 'UTC' });
const PRIMARY = `${BTN} bg-blue-600 hover:bg-blue-500 text-white`;
const QUIET = `${BTN} bg-gray-800 hover:bg-gray-700 text-gray-100`;

export default function ReviewView({ month, today, tick, bump }: ViewProps) {
  const [data, setData] = useState<ReviewPayload | null>(null);
  const [cats, setCats] = useState<CategoryRow[]>([]);
  const [auto, setAuto] = useState(0);
  const [sorting, setSorting] = useState(false);
  const [idx, setIdx] = useState(0);
  const [undo, setUndo] = useState<UndoToken[]>([]);
  const [splitting, setSplitting] = useState(false);
  const [parts, setParts] = useState<{ categoryId: string; dollars: string }[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [r, c, m] = await Promise.all([
      api<ReviewPayload>('/api/budget/review?limit=100'),
      api<{ categories: CategoryRow[] }>('/api/budget/categories'),
      api<{ autoSortedCount?: number }>(`/api/budget/month?month=${month}`),
    ]);
    if (r.ok) { setData(r.data); setError(''); } else setError(r.data.error ?? 'Could not load the review list');
    if (c.ok) setCats(c.data.categories.filter(x => !x.archived));
    setAuto(m.ok ? m.data.autoSortedCount ?? 0 : 0);
  }, [month]);
  useEffect(() => { load(); }, [load, tick]);

  const group: ReviewGroup | undefined = data?.groups[idx];
  const transfers = cats.find(c => c.name === 'Transfers' && c.kind === 'excluded');
  const name = (id: number) => cats.find(c => c.id === id)?.name ?? '';

  // The list shrinks after a save, so the next store takes the same place.
  async function send(body: unknown) {
    setBusy(true); setError('');
    const r = await api<AssignResult>('/api/budget/assign', 'POST', body);
    setBusy(false);
    if (!r.ok) { setError(r.data.error ?? 'Could not save'); return; }
    setUndo(u => [...u, r.data.undo]);
    setSplitting(false);
    bump();
    await load();
  }

  async function undoLast() {
    const token = undo[undo.length - 1];
    if (!token) return;
    setBusy(true); setError('');
    const r = await api<{ restored: number }>('/api/budget/assign/undo', 'POST', { undo: token });
    setBusy(false);
    if (!r.ok) { setError(r.data.error ?? 'Could not undo'); return; }
    setUndo(u => u.slice(0, -1));
    bump();
    await load();
  }

  async function undoAuto() {
    setError('');
    const r = await api<{ restored: number }>('/api/budget/assign/undo-auto', 'POST', {});
    if (!r.ok) { setError(r.data.error ?? 'Could not undo'); return; }
    bump();
    await load();
  }

  function startSplit() { setParts([{ categoryId: '', dollars: '' }, { categoryId: '', dollars: '' }]); setSplitting(true); }
  function saveSplit() {
    if (!group) return;
    const body = parts.map((p, i) => ({ categoryId: Number(p.categoryId), amountCents: i === parts.length - 1 && !p.dollars.trim() ? null : Math.round(Number(p.dollars) * 100) }));
    if (body.some(p => !p.categoryId || (p.amountCents != null && !(p.amountCents > 0)))) { setError('Pick a category and an amount for every part. Only the last part can be left empty to take the rest.'); return; }
    send({ txnIds: group.txnIds, categoryId: null, parts: body });
  }

  const optionGroups = [...new Set(cats.map(c => c.groupName))];
  const select = (value: string, onChange: (v: string) => void, label: string) => (
    <select aria-label={label} className="input min-h-11" value={value} onChange={e => onChange(e.target.value)}>
      <option value="">{label}</option>
      {optionGroups.map(g => <optgroup key={g} label={g}>{cats.filter(c => c.groupName === g).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>)}
    </select>
  );

  if (!data) return error ? <p role="alert" className="text-sm text-red-400">{error} <button className="min-h-11 underline" onClick={() => { setError(''); load(); }}>Try again</button></p> : <p className="text-sm text-gray-400">Loading...</p>;
  const rows = data.groups.reduce((t, g) => t + g.count, 0);
  const marks = group ? group.txnIds.filter(id => data.hintTxnIds.includes(id)) : [];

  return (
    <section className="space-y-4">
      {error && <div role="alert" className="flex items-start justify-between gap-3 rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300"><span>{error}</span><button className="underline" onClick={() => setError('')}>Dismiss</button></div>}
      {auto > 0 && <p className="text-sm text-gray-300">Auto-sorted {auto} {auto === 1 ? 'charge' : 'charges'}. <button className="underline" onClick={undoAuto}>Undo</button></p>}

      {!sorting || !group ? (
        data.totalGroups === 0
          ? <p className="text-sm text-gray-300">Nothing needs sorting. New charges show up here after the next sync.</p>
          : (
            <div className="space-y-2">
              <p className="text-sm text-gray-300">{money(data.uncategorisedOutCents)} out and {money(data.uncategorisedInCents)} in have no category yet.</p>
              <button className={PRIMARY} onClick={() => { setIdx(0); setSorting(true); }}>Sort {data.groups.length} {data.groups.length === 1 ? 'store' : 'stores'} (about {rows} {rows === 1 ? 'charge' : 'charges'})</button>
            </div>
          )
      ) : (
        <div className="space-y-3 rounded-md border border-gray-800 bg-gray-900 p-4">
          <p className="text-sm text-gray-300">{idx + 1} of {data.groups.length}</p>
          <div>
            <p className="text-2xl font-semibold text-white break-words">{group.sample}</p>
            <p className="text-sm text-gray-300">{group.count} {group.count === 1 ? 'charge' : 'charges'}, {group.firstDate === group.lastDate ? shortDay(group.firstDate, today) : `${shortDay(group.firstDate, today)} to ${shortDay(group.lastDate, today)}`}</p>
            <p className="text-sm text-gray-300 tabular-nums">{group.outCents > 0 && <>Out {money(group.outCents)}</>}{group.outCents > 0 && group.inCents > 0 && ', '}{group.inCents > 0 && <>In {money(group.inCents)}</>}</p>
            <p className="text-xs text-gray-400">{group.broad ? 'This choice applies to every charge from this store, and a big store sells many kinds of things.' : 'Your choice is remembered for this store.'}</p>
          </div>
          {group.suggest && <p className="text-xs text-gray-400">{Math.round(group.suggest.share * 100)}% of the charges you sorted from this store are in {name(group.suggest.categoryId)}.</p>}
          <div className="flex flex-wrap gap-2">
            {group.looksLikeTransfer && transfers && <button disabled={busy} className={QUIET} onClick={() => send({ key: group.key, categoryId: transfers.id, always: true })}>Not counted</button>}
            {group.chips.filter(id => cats.some(c => c.id === id)).map(id => <button key={id} disabled={busy} className={PRIMARY} onClick={() => send({ key: group.key, categoryId: id, always: true })}>{name(id)}</button>)}
          </div>
          <div className="max-w-xs">{select('', v => v && send({ key: group.key, categoryId: Number(v), always: true }), 'More')}</div>
          <div className="flex flex-wrap gap-2">
            {marks.length > 0 && transfers && <button disabled={busy} className={QUIET} onClick={() => send({ txnIds: marks, categoryId: transfers.id })}>Mark transfers</button>}
            {group.txnIds.length === 1 && !splitting && <button className={QUIET} onClick={startSplit}>Split</button>}
            <button className={QUIET} onClick={() => { setSplitting(false); setIdx(i => i + 1); }}>Skip</button>
          </div>
          {splitting && (
            <div className="space-y-2 border-t border-gray-800 pt-3">
              {parts.map((p, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2">
                  <div className="min-w-40 flex-1">{select(p.categoryId, v => setParts(ps => ps.map((x, j) => (j === i ? { ...x, categoryId: v } : x))), 'Category')}</div>
                  <input aria-label="Amount in dollars" inputMode="decimal" className="input min-h-11 w-28 tabular-nums" placeholder={i === parts.length - 1 ? 'The rest' : 'Amount'} value={p.dollars} onChange={e => setParts(ps => ps.map((x, j) => (j === i ? { ...x, dollars: e.target.value } : x)))} />
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                {parts.length < 4 && <button className={QUIET} onClick={() => setParts(ps => [...ps, { categoryId: '', dollars: '' }])}>Add a part</button>}
                <button disabled={busy} className={PRIMARY} onClick={saveSplit}>Save split</button>
                <button className={QUIET} onClick={() => setSplitting(false)}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}

      {sorting && !group && data.totalGroups > 0 && <p className="text-sm text-gray-300">That was the last store in this list. {data.totalGroups} left.</p>}
      {undo.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-md bg-gray-900 px-3 py-2 text-sm text-gray-300">
          <span>{undo.length} {undo.length === 1 ? 'change' : 'changes'} this session.</span>
          <button disabled={busy} className={QUIET} onClick={undoLast}>Undo last</button>
        </div>
      )}
    </section>
  );
}
