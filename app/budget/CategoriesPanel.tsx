'use client';
import { useEffect, useState } from 'react';
import { api } from '@/app/books/ui';
import type { BudgetPrefs, CatKind, CategoryPatchIn, CategoryRow } from '@/lib/budget/types';

type Cat = CategoryRow & { txnCount: number; limitCents: number | null };
const KIND_LABEL: Record<CatKind, string> = { spending: 'Spending', income: 'Income', excluded: 'Not counted' };
const plural = (n: number) => `${n} ${n === 1 ? 'category' : 'categories'}`;
const BTN = 'min-h-11 rounded-md bg-gray-800 px-3 py-1.5 text-sm text-gray-100 hover:bg-gray-700 focus-visible:outline-2 outline-blue-400';

export default function CategoriesPanel({ onSummary }: { onSummary: (k: string, t: string) => void }) {
  const [cats, setCats] = useState<Cat[] | null>(null);
  const [autoSort, setAutoSort] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [tick, setTick] = useState(0);
  const [msg, setMsg] = useState<{ at: string; text: string; bad: boolean } | null>(null);
  const [draft, setDraft] = useState({ groupName: '', name: '', kind: 'spending' as CatKind });
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null);
  const [mergeFrom, setMergeFrom] = useState<{ id: number; to: string } | null>(null);

  useEffect(() => {
    let live = true;
    Promise.all([api<{ categories: Cat[] }>('/api/budget/categories?archived=1'), api<BudgetPrefs>('/api/budget/prefs')])
      .then(([c, p]) => {
        if (!live) return;
        if (c.ok) { setCats(c.data.categories); setLoadErr(''); onSummary('categories', plural(c.data.categories.filter(x => !x.archived).length)); } else setLoadErr(c.data.error ?? 'Could not load categories. Reload the page to try again.');
        if (p.ok) setAutoSort(p.data.autoSort);
      })
      .catch(() => { if (live) setLoadErr('Could not reach the server. Try again in a moment.'); });
    return () => { live = false; };
  }, [tick, onSummary]);

  // `at` is the control the message belongs to: a category id, 'add' or 'top'.
  async function run(r: Promise<{ ok: boolean; data: { error?: string } }>, done: string, at: string) {
    setMsg(null);
    const res = await r;
    if (!res.ok) { setMsg({ at, text: res.data.error ?? 'That did not work. Try again.', bad: true }); return false; }
    setMsg({ at, text: done, bad: false });
    setTick(t => t + 1);
    return true;
  }
  const says = (at: string) => msg?.at === at && (msg.bad
    ? <p role="alert" className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">{msg.text}</p>
    : <p role="status" className="text-sm text-green-400">{msg.text}</p>);
  const patch = (id: number, b: CategoryPatchIn, done: string) => run(api(`/api/budget/categories/${id}`, 'PATCH', b), done, String(id));

  if (!cats) return loadErr ? <p role="alert" className="text-sm text-red-400">{loadErr}</p> : <p className="text-sm text-gray-400">Loading...</p>;
  const groups = [...new Set(cats.map(c => c.groupName))];
  const kindOf = (id: number) => cats.find(c => c.id === id)?.kind;

  return (
    <div className="space-y-4">
      {loadErr && <p role="alert" className="text-sm text-red-400">{loadErr}</p>}
      <div className="space-y-1">
        <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
          <input type="checkbox" className="h-5 w-5" checked={autoSort} onChange={e => run(api('/api/budget/prefs', 'PUT', { autoSort: e.target.checked }), e.target.checked ? 'Auto-sort is on' : 'Auto-sort is off', 'top')} />
          Sort card payments and transfers automatically
        </label>
        <p className="text-xs text-gray-400">Only certain rows: both sides of a move between your accounts, and payments onto a card. A single charge is never sorted this way.</p>
        <button className={BTN} onClick={() => run(api('/api/budget/assign/undo-auto', 'POST', {}), 'Auto-sort undone and turned off', 'top')}>Undo auto-sort</button>
        {says('top')}
      </div>

      {groups.map(g => (
        <div key={g} className="space-y-1">
          <h4 className="text-sm font-medium text-gray-100">{g}</h4>
          <ul className="divide-y divide-gray-800">
            {cats.filter(c => c.groupName === g).map(c => (
              <li key={c.id} className={c.archived ? 'opacity-60' : ''}>
                <details>
                  <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 focus-visible:outline-2 outline-blue-400 [&::-webkit-details-marker]:hidden">
                    <span className="min-w-0 truncate text-sm text-gray-100">{c.name}{c.archived && ' (archived)'}</span>
                    <span className="shrink-0 text-xs text-gray-400">{KIND_LABEL[c.kind]}</span>
                  </summary>
                  <div className="space-y-2 pb-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {renaming?.id === c.id ? (
                        <>
                          <input aria-label="New name" className="input min-h-11 max-w-60" value={renaming.name} onChange={e => setRenaming({ id: c.id, name: e.target.value })} />
                          <button className={BTN} onClick={async () => { if (await patch(c.id, { name: renaming.name }, 'Renamed')) setRenaming(null); }}>Save name</button>
                          <button className={BTN} onClick={() => setRenaming(null)}>Cancel</button>
                        </>
                      ) : (
                        <button className={BTN} onClick={() => setRenaming({ id: c.id, name: c.name })}>Rename</button>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-sm text-gray-300">
                      <select aria-label={`Type of ${c.name}`} className="input min-h-11 max-w-40" value={c.kind} onChange={e => patch(c.id, { kind: e.target.value as CatKind }, 'Type changed')}>
                        {(Object.keys(KIND_LABEL) as CatKind[]).map(k => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
                      </select>
                      {c.kind === 'spending' && (
                        <label className="flex min-h-11 cursor-pointer items-center gap-2"><input type="checkbox" className="h-5 w-5" checked={c.rolloverFrom != null} onChange={e => patch(c.id, { rolloverOn: e.target.checked }, e.target.checked ? 'Rollover on' : 'Rollover off')} />Carry unspent money over</label>
                      )}
                      <button className={BTN} onClick={() => patch(c.id, { archived: !c.archived }, c.archived ? 'Restored' : 'Archived')}>{c.archived ? 'Restore' : 'Archive'}</button>
                      {!c.archived && <button className={BTN} onClick={() => setMergeFrom({ id: c.id, to: '' })}>Merge into another</button>}
                    </div>
                    {mergeFrom?.id === c.id && (
                      <div className="flex flex-wrap items-center gap-2">
                        <select aria-label="Merge into" className="input min-h-11 max-w-60" value={mergeFrom.to} onChange={e => setMergeFrom({ id: c.id, to: e.target.value })}>
                          <option value="">Pick a category</option>
                          {cats.filter(o => !o.archived && o.id !== c.id && o.kind === kindOf(c.id)).map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
                        </select>
                        <button className={BTN} disabled={!mergeFrom.to} onClick={async () => {
                          if (!confirm(`Move everything from ${c.name} into the other category? ${c.name} is archived afterwards.`)) return;
                          if (await run(api('/api/budget/categories/merge', 'POST', { fromId: c.id, toId: Number(mergeFrom.to) }), 'Merged', String(c.id))) setMergeFrom(null);
                        }}>Merge</button>
                        <button className={BTN} onClick={() => setMergeFrom(null)}>Cancel</button>
                      </div>
                    )}
                    {says(String(c.id))}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </div>
      ))}

      <form className="space-y-2 rounded-md border border-gray-800 p-3" onSubmit={async e => {
        e.preventDefault();
        if (await run(api('/api/budget/categories', 'POST', draft), 'Category added', 'add')) setDraft({ ...draft, name: '' });
      }}>
        <h4 className="text-sm font-medium text-gray-100">Add a category</h4>
        <div className="flex flex-wrap gap-2">
          <input aria-label="Group" className="input min-h-11 max-w-40" placeholder="Group" list="budget-groups" value={draft.groupName} onChange={e => setDraft({ ...draft, groupName: e.target.value })} />
          <datalist id="budget-groups">{groups.map(g => <option key={g} value={g} />)}</datalist>
          <input aria-label="Name" className="input min-h-11 max-w-60" placeholder="Name" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
          <select aria-label="Type" className="input min-h-11 max-w-40" value={draft.kind} onChange={e => setDraft({ ...draft, kind: e.target.value as CatKind })}>
            {(Object.keys(KIND_LABEL) as CatKind[]).map(k => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
          </select>
          <button type="submit" className="min-h-11 rounded-md bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-500 focus-visible:outline-2 outline-blue-400">Add category</button>
        </div>
        {says('add')}
      </form>
    </div>
  );
}
