'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, money } from '@/app/books/ui';
import { addDays } from '@/lib/books/dates';
import type { Bill, BillsPayload, Cadence, ViewProps } from '@/lib/budget/types';

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-blue-400';
const PRIMARY = `min-h-11 rounded-md bg-blue-600 px-3 text-sm text-white hover:bg-blue-500 ${FOCUS}`;
const QUIET = `min-h-11 rounded-md border border-gray-700 px-3 text-sm text-gray-200 hover:text-white ${FOCUS}`;
const CADENCES: Cadence[] = ['weekly', 'biweekly', 'monthly', 'quarterly', 'yearly'];
const toCents = (v: string) => Math.round(parseFloat(v) * 100);
const dollars = (c: number) => (Math.abs(c) / 100).toFixed(2);

type Draft = { key: string | null; label: string; amount: string; out: boolean; cadence: Cadence; nextDate: string };

export default function BillsView({ today, tick, bump }: ViewProps) {
  const [data, setData] = useState<BillsPayload | null>(null);
  const [dismissed, setDismissed] = useState<Bill[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const r = await api<BillsPayload>('/api/budget/bills');
    if (r.ok) setData(r.data); else setError(r.data.error ?? 'Could not load bills');
  }, []);
  useEffect(() => { load(); }, [load, tick]);

  const send = async (method: string, url: string, body?: unknown) => {
    const r = await api(url, method, body);
    if (!r.ok) { setError(r.data.error ?? 'That did not work, try again'); return false; }
    setError(''); setDismissed(null); setDraft(null); bump();
    return true;
  };
  const decide = (key: string, action: 'confirm' | 'dismiss' | 'restore') => send('PATCH', '/api/budget/bills', { key, action });
  const showDismissed = async () => {
    const r = await api<BillsPayload>('/api/budget/bills?dismissed=1');
    if (!r.ok) return setError(r.data.error ?? 'Could not load dismissed bills');
    const live = new Set(data?.bills.map(b => b.key));
    setDismissed(r.data.bills.filter(b => !live.has(b.key)));
  };
  const save = async () => {
    if (!draft) return;
    const cents = toCents(draft.amount);
    if (!Number.isFinite(cents) || cents <= 0) return setError('Enter an amount above zero');
    const signed = draft.out ? -cents : cents;
    // A date sent for a detected bill pins it (rolled forward, shown active), so send only what changed.
    const was = data?.bills.find(b => b.key === draft.key);
    if (draft.key) await send('PATCH', '/api/budget/bills', { key: draft.key, action: 'confirm', amountCents: signed, ...(draft.label !== was?.label && { label: draft.label }), ...(draft.cadence !== was?.cadence && { cadence: draft.cadence }), ...(draft.nextDate !== was?.nextDate && { nextDate: draft.nextDate }) });
    else await send('POST', '/api/budget/bills', { label: draft.label, amountCents: signed, cadence: draft.cadence, nextDate: draft.nextDate });
  };
  const edit = (b: Bill) => setDraft({ key: b.key, label: b.label, amount: dollars(b.amountCents), out: b.amountCents < 0, cadence: b.cadence, nextDate: b.nextDate });

  if (!data) return <p className="text-sm text-gray-400">{error || 'Loading...'}</p>;
  const soon = addDays(today, 30);
  const groups: [string, Bill[]][] = [
    ['Price went up', data.bills.filter(b => b.priceChange && b.state !== 'missed')],
    ['Missed', data.bills.filter(b => b.state === 'missed')],
    ['Coming in the next 30 days', data.bills.filter(b => !b.priceChange && b.state === 'active' && b.nextDate <= soon)],
    ['Later', data.bills.filter(b => !b.priceChange && b.state === 'active' && b.nextDate > soon)],
  ];

  const line = (b: Bill) => (
    <li key={b.key} className="space-y-1 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate text-gray-100">{b.label}</span>
        <span className={`tabular-nums ${b.amountCents < 0 ? 'text-gray-100' : 'text-green-400'}`}>{b.amountCents < 0 ? '' : '+'}{money(b.amountCents)}{b.variable ? ' about' : ''}</span>
      </div>
      <p className="text-xs text-gray-400">
        {b.cadence}, {b.state === 'missed' ? `was due ${b.nextDate}` : `next ${b.nextDate}`}
        {b.priceChange && `, price went from ${money(Math.abs(b.priceChange.fromCents))} to ${money(Math.abs(b.priceChange.toCents))}`}
        {b.status === 'suggested' && ', not confirmed yet'}
      </p>
      <div className="flex flex-wrap gap-2">
        {b.status === 'suggested' && <button className={PRIMARY} onClick={() => decide(b.key, 'confirm')}>Confirm bill</button>}
        {b.status === 'suggested' && <button className={QUIET} onClick={() => decide(b.key, 'dismiss')}>Dismiss</button>}
        <button className={QUIET} onClick={() => edit(b)}>Edit</button>
        {b.status === 'confirmed' && <button className={QUIET} onClick={() => decide(b.key, 'restore')}>Unconfirm</button>}
        {b.status === 'manual' && <button className={QUIET} onClick={() => confirm('Delete this bill?') && send('DELETE', `/api/budget/bills?key=${encodeURIComponent(b.key)}`)}>Delete</button>}
      </div>
    </li>
  );

  return (
    <div className="space-y-6">
      {error && <div role="alert" className="flex items-start justify-between gap-3 rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300"><span>{error}</span><button className="min-h-11 px-2 underline" onClick={() => setError('')}>Dismiss</button></div>}
      <p className="text-xs text-gray-400">Found from {data.monthsOfData} {data.monthsOfData === 1 ? 'month' : 'months'} of history; quarterly and yearly bills must be added by hand.</p>
      {data.bills.length === 0 && <p className="text-sm text-gray-300">No repeating bills found yet. They show up after three matching charges. You can also add one below.</p>}
      {groups.filter(([, l]) => l.length).map(([title, l]) => (
        <section key={title}>
          <h2 className="text-base text-gray-100">{title}</h2>
          <ul className="divide-y divide-gray-800">{l.map(line)}</ul>
        </section>
      ))}

      {draft ? (
        <form className="space-y-3 rounded-md border border-gray-800 p-4" onSubmit={e => { e.preventDefault(); save(); }}>
          <h2 className="text-base text-gray-100">{draft.key ? 'Edit bill' : 'Add bill'}</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="bill-label">Name</label><input id="bill-label" className="input" required maxLength={60} value={draft.label} onChange={e => setDraft({ ...draft, label: e.target.value })} /></div>
            <div><label className="label" htmlFor="bill-amount">Amount in dollars</label><input id="bill-amount" className="input" required inputMode="decimal" value={draft.amount} onChange={e => setDraft({ ...draft, amount: e.target.value })} /></div>
            <div><label className="label" htmlFor="bill-dir">Money</label><select id="bill-dir" className="input" value={draft.out ? 'out' : 'in'} onChange={e => setDraft({ ...draft, out: e.target.value === 'out' })}><option value="out">Goes out</option><option value="in">Comes in</option></select></div>
            <div><label className="label" htmlFor="bill-cadence">How often</label><select id="bill-cadence" className="input" value={draft.cadence} onChange={e => setDraft({ ...draft, cadence: e.target.value as Cadence })}>{CADENCES.map(c => <option key={c} value={c}>{c}</option>)}</select></div>
            <div><label className="label" htmlFor="bill-date">Next date</label><input id="bill-date" type="date" className="input" required value={draft.nextDate} onChange={e => setDraft({ ...draft, nextDate: e.target.value })} /></div>
          </div>
          <div className="flex gap-2"><button type="submit" className={PRIMARY}>{draft.key ? 'Save bill' : 'Add bill'}</button><button type="button" className={QUIET} onClick={() => setDraft(null)}>Cancel</button></div>
        </form>
      ) : (
        <button className={QUIET} onClick={() => setDraft({ key: null, label: '', amount: '', out: true, cadence: 'monthly', nextDate: addDays(today, 7) })}>Add bill</button>
      )}

      {data.dismissedCount > 0 && !dismissed && <button className={`${QUIET} border-transparent`} onClick={showDismissed}>Show {data.dismissedCount} dismissed</button>}
      {dismissed && (
        <section>
          <h2 className="text-base text-gray-100">Dismissed</h2>
          <ul className="divide-y divide-gray-800">{dismissed.map(b => (
            <li key={b.key} className="flex items-center justify-between gap-3 py-2"><span className="min-w-0 truncate text-gray-300">{b.label}, {money(Math.abs(b.amountCents))} {b.cadence}</span><button className={QUIET} onClick={() => decide(b.key, 'restore')}>Restore</button></li>
          ))}</ul>
        </section>
      )}
    </div>
  );
}
