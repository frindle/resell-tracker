'use client';

import { useMemo, useState } from 'react';
import { api, money } from '@/app/books/ui';
import SplitEditor from '@/app/books/bank/SplitEditor';
import { guessColumns, normalizeRows, parseCsvText } from '@/lib/budget/csv';
import type { CatKind, CheckItem, ColumnMap, DateOrder, ImportResponse } from '@/lib/budget/types';

const FIELDS: [keyof ColumnMap, string][] = [
  ['date', 'Date'], ['amount', 'Amount'], ['debit', 'Debit'], ['credit', 'Credit'], ['desc', 'Store'], ['stmt', 'Statement text'],
  ['category', 'Category'], ['group', 'Group'], ['account', 'Account'], ['type', 'Type'],
];
const ORDERS: [DateOrder, string][] = [['mdy', 'Month first (3/14/2026)'], ['dmy', 'Day first (14/3/2026)'], ['ymd', 'Year first (2026-03-14)']];
const WHY: Record<CheckItem['reason'], string> = {
  ambiguous_split: 'These rows look like parts of one charge, but more than one bank charge could be it. Nothing was changed.',
  tracker_conflict: 'Your file and your tracker disagree about whether this charge is yours or the business. Nothing was changed.',
  undecided_row: 'You have not told your tracker whether this charge is personal or business yet, so it is not counted.',
  split_mismatch: 'The parts in your file do not match how your tracker split this charge. Nothing was changed.',
  too_big: 'Too many rows on the same day at one store to match as one charge. Nothing was changed.',
};
const btn = 'min-h-11 rounded-md border border-gray-700 px-3 text-sm text-gray-300 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400 disabled:opacity-50';
const primary = 'min-h-11 rounded-md bg-blue-600 px-4 text-sm text-white hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-blue-400 disabled:opacity-50';
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export default function ImportPanel() {
  const [table, setTable] = useState<string[][] | null>(null);
  const [map, setMap] = useState<ColumnMap | null>(null);
  const [pick, setPick] = useState<DateOrder | null>(null);
  const [flip, setFlip] = useState<boolean | null>(null);
  const [kinds, setKinds] = useState<Record<string, CatKind>>({});
  const [res, setRes] = useState<ImportResponse | null>(null);
  const [cats, setCats] = useState<string[] | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [saveRules, setSaveRules] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  const norm = useMemo(() => (table && map ? normalizeRows(table.slice(1), map, { dateOrder: pick ?? undefined }) : null), [table, map, pick]);
  const needOrder = !!norm?.dateAmbiguous;

  async function load(file: File | undefined) {
    if (!file) return;
    setRes(null); setMsg(''); setErr(''); setPick(null); setFlip(null); setKinds({}); setEditing(null); setSaveRules(false);
    const t = parseCsvText(await file.text());
    if (t.length < 2) { setTable(null); setMap(null); setErr('That file has no rows.'); return; }
    setTable(t); setMap(guessColumns(t[0]));
  }

  async function run(dryRun: boolean, over: { flip?: boolean | null; kinds?: Record<string, CatKind> } = {}) {
    if (!norm) return;
    setBusy(true); setErr(''); setMsg('');
    const r = await api<ImportResponse>('/api/budget/import', 'POST', { rows: norm.rows, flip: over.flip === undefined ? flip : over.flip, kindOverrides: over.kinds ?? kinds, dryRun, saveRules });
    setBusy(false);
    if (!r.ok) { setErr(r.data.error ?? 'The import failed.'); return; }
    if (dryRun) { setRes(r.data); return; }
    const a = r.data.applied!;
    setRes(null);
    setMsg(`Done: ${plural(a.assigned, 'charge')} sorted, ${plural(a.created, 'new category', 'new categories')}, ${plural(a.rules, 'store rule')}.`);
  }

  async function edit(i: number) {
    setEditing(i);
    if (cats == null) {
      const r = await api<{ categories: string[] }>('/api/books/bank/rules');
      setCats(r.ok ? r.data.categories : []);
    }
  }

  async function saveSplit(id: number, parts: Record<string, unknown>[]) {
    setBusy(true); setErr('');
    const r = await api(`/api/books/bank/transactions/${id}`, 'PATCH', { action: 'split', parts });
    setBusy(false);
    if (!r.ok) { setErr(r.data.error ?? 'The split was not saved.'); return; }
    setEditing(null);
    await run(true);
  }

  const plan = res?.plan;
  const tie = !!plan && plan.flipAuto && plan.vote.same === plan.vote.opposite;

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-300">The file stays on this device and is not kept. Account names stay on this device too. Only the date, store, category and amount of each row are sent to your tracker, and it keeps the category names. It keeps store names only if you ask it to sort new charges. If your file has Tags or Notes columns, delete them first.</p>
      {err && <div role="alert" className="flex items-start justify-between gap-2 rounded-md border border-red-900 bg-red-950 p-3 text-sm text-red-300"><span>{err}</span><button onClick={() => setErr('')} aria-label="Dismiss" className="min-h-11 px-2">x</button></div>}
      {msg && <p role="status" className="text-sm text-green-400">{msg}</p>}

      <label className="block text-sm text-gray-300">Origin export (.csv)
        <input type="file" accept=".csv,text/csv" onChange={e => load(e.target.files?.[0])} className="mt-1 block min-h-11 w-full text-sm text-gray-300" />
      </label>

      {table && map && norm && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {FIELDS.map(([f, label]) => (
              <label key={f} className="text-xs text-gray-400">{label}
                <select className="input mt-1 w-full" value={map[f] ?? ''} onChange={e => { setMap({ ...map, [f]: e.target.value === '' ? null : Number(e.target.value) }); setRes(null); }}>
                  <option value="">(none)</option>
                  {table[0].map((h, k) => <option key={k} value={k}>{h || `Column ${k + 1}`}</option>)}
                </select>
              </label>
            ))}
          </div>
          {needOrder && (
            <fieldset className="space-y-1 text-sm text-gray-300">
              <legend className="mb-1">Which way are the dates written?</legend>
              {ORDERS.map(([o, label]) => <label key={o} className="flex min-h-11 items-center gap-2"><input type="radio" name="order" checked={pick === o} onChange={() => { setPick(o); setRes(null); }} />{label}</label>)}
            </fieldset>
          )}
          <p className="text-xs text-gray-400">{plural(norm.rows.length, 'row')} read{norm.rejected > 0 && `, ${plural(norm.rejected, 'row')} skipped (no date, amount or store)`}. First rows as read:</p>
          <ul className="space-y-1 text-sm text-gray-300">
            {norm.rows.slice(0, 5).map((r, k) => (
              <li key={k} className="flex flex-wrap justify-between gap-x-3 rounded-md bg-gray-900 px-3 py-2">
                <span className="min-w-0 break-words">{r.date ?? 'no date'} - {r.desc || r.category} - {r.category}</span>
                <span className="tabular-nums">{r.amountCents == null ? '' : money(r.amountCents)}</span>
              </li>
            ))}
          </ul>
          <button disabled={busy || needOrder || map.category == null || !norm.rows.length} onClick={() => run(true)} className={primary}>{busy && !res ? 'Checking...' : 'Check the file'}</button>
          {needOrder && <p className="text-xs text-gray-400">Pick the date order first.</p>}
        </div>
      )}

      {plan && res && (
        <div className="space-y-4 border-t border-gray-800 pt-4">
          <div className="space-y-2 text-sm text-gray-300">
            <p>{tie
              ? 'We cannot tell which way your amounts go. Pick one below.'
              : plan.flip ? 'Your file writes money you spent as positive, so we flip the signs to match your bank.' : 'Your file writes money you spent as negative, the same as your bank.'}</p>
            <button disabled={busy} onClick={() => { const next = tie ? false : !plan.flip; setFlip(next); run(true, { flip: next }); }} className={btn}>{tie ? 'Use the signs as they are' : plan.flip ? 'Do not flip the signs' : 'Flip the signs'}</button>
            {tie && <button disabled={busy} onClick={() => { setFlip(true); run(true, { flip: true }); }} className={`${btn} ml-2`}>Flip the signs</button>}
          </div>

          <ul className="space-y-1 text-sm text-gray-300">
            <li><span className="tabular-nums text-white">{plan.counts.matched}</span> rows match a bank charge and will get a category.</li>
            {plan.counts.splits > 0 && <li><span className="tabular-nums text-white">{plan.counts.splits}</span> bank {plan.counts.splits === 1 ? 'charge' : 'charges'} will be split into parts.</li>}
            {plan.counts.ambiguous > 0 && <li><span className="tabular-nums text-white">{plan.counts.ambiguous}</span> rows could be more than one bank charge, so they are left alone.</li>}
            {plan.counts.unmatched > 0 && <li><span className="tabular-nums text-white">{plan.counts.unmatched}</span> rows have no bank charge yet, so there is nothing to sort for them.</li>}
            {plan.counts.beforeFeed > 0 && <li><span className="tabular-nums text-white">{plan.counts.beforeFeed}</span> rows are older than your bank history.</li>}
            {plan.counts.skippedUser > 0 && <li><span className="tabular-nums text-white">{plan.counts.skippedUser}</span> rows are charges you already sorted by hand, so they stay as they are.</li>}
            <li>{plan.matchedBy.statement} matched on the bank statement text, {plan.matchedBy.description} on the store name.</li>
          </ul>

          {plan.newCategories.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-white">New categories</h3>
              {plan.newCategories.map(c => (
                <label key={c.name} className="flex min-h-11 flex-wrap items-center justify-between gap-2 text-sm text-gray-300">
                  <span className="min-w-0 break-words">{c.name} ({plural(c.rows, 'row')}, group {c.group})</span>
                  <select className="input" value={c.kind} disabled={busy} onChange={e => { const k = { ...kinds, [c.name.toLowerCase()]: e.target.value as CatKind }; setKinds(k); run(true, { kinds: k }); }}>
                    <option value="spending">Spending</option><option value="income">Income</option><option value="excluded">Not counted</option>
                  </select>
                </label>
              ))}
            </div>
          )}

          {plan.newRules.length + plan.changedRules.length > 0 && (
            <label className="flex min-h-11 items-center gap-3 text-sm text-gray-300">
              <input type="checkbox" checked={saveRules} disabled={busy} onChange={e => setSaveRules(e.target.checked)} className="size-5 accent-blue-500" />
              Also sort new charges from {plural(plan.newRules.length + plan.changedRules.length, 'store')} the way this file does{plan.keptUserRules > 0 && '. Rules you made stay as they are'}
            </label>
          )}

          {(res.plan.sample.length > 0 || res.plan.ambiguousSample.length > 0) && (
            <details className="text-sm text-gray-300">
              <summary className="min-h-11 cursor-pointer py-2">See examples</summary>
              <ul className="space-y-1">
                {res.plan.sample.map((s, k) => <li key={`m${k}`} className="flex flex-wrap justify-between gap-x-3"><span className="min-w-0 break-words">{s.date} {s.desc} to {s.categoryName}</span><span className="tabular-nums">{money(s.amountCents)}</span></li>)}
                {res.plan.ambiguousSample.map((s, k) => <li key={`a${k}`} className="flex flex-wrap justify-between gap-x-3 text-gray-400"><span className="min-w-0 break-words">{s.date} {s.desc} (left alone)</span><span className="tabular-nums">{money(s.amountCents)}</span></li>)}
              </ul>
            </details>
          )}

          {plan.checkThese.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-white">Check these ({plan.checkThese.length})</h3>
              {plan.checkThese.map((c, k) => {
                const two = c.reason === 'undecided_row' && c.row != null && c.parts.length > 1 && cats?.length !== 0;   // no category list = books are off
                const ex = c.parts.filter(p => p.excluded);
                const rest = c.parts.filter(p => !p.excluded).reduce((a, p) => a + p.cents, 0);
                const initial = [...ex.map(p => ({ cents: p.cents, kind: 'order' as const })), ...(rest > 0 ? [{ cents: rest, kind: 'personal' as const }] : [])];
                return (
                  <div key={k} className="space-y-2 rounded-md border border-gray-800 bg-gray-900 p-3 text-sm text-gray-300">
                    <p>{WHY[c.reason]}</p>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div><div className="text-xs text-gray-400">Your file</div>{c.parts.map((p, j) => <div key={j} className="flex justify-between gap-2"><span className="min-w-0 break-words">{p.categoryName}</span><span className="tabular-nums">{money(p.cents)}</span></div>)}</div>
                      <div><div className="text-xs text-gray-400">Your tracker</div>{c.row
                        ? <div className="flex justify-between gap-2"><span className="min-w-0 break-words">{c.row.date} {c.row.description}</span><span className="tabular-nums">{money(c.row.amountCents)}</span></div>
                        : <div>More than one charge could be it.</div>}</div>
                    </div>
                    {c.reason === 'undecided_row' && (two
                      ? editing === k && cats && cats.length > 0
                        ? <SplitEditor row={{ id: c.row!.id, amountCents: c.row!.amountCents, description: c.row!.description, mapped: c.row!.mapped }} cats={cats} busy={busy} initial={initial} onSubmit={p => saveSplit(c.row!.id, p)} onCancel={() => setEditing(null)} />
                        : <button disabled={busy} onClick={() => edit(k)} className={btn}>Split it here</button>
                      : <a href="/books/bank" className="inline-flex min-h-11 items-center text-blue-400 underline">Decide this charge on the bank page</a>)}
                  </div>
                );
              })}
            </div>
          )}

          <button disabled={busy || tie} onClick={() => run(false, { flip: plan.flip })} className={primary}>{busy ? 'Importing...' : `Import ${plural(plan.counts.matched, 'row')}`}</button>
        </div>
      )}
    </div>
  );
}
