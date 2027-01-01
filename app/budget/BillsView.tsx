'use client';

import { useEffect, useState } from 'react';
import { api, money, nice } from '@/app/books/ui';
import { addDays, monthOf, nextMonth } from '@/lib/books/dates';
import { daysInMonth, monthsBetween } from '@/lib/budget/dates';
import { billsByDay } from '@/lib/budget/recurring';
import type { Bill, BillsPayload, Cadence, CategoryRow, ViewProps } from '@/lib/budget/types';
import { CategoryOptions, usable } from './CategoryPicker';
import { CAD, CatIcon, dollars, FOCUS, LINK, MonthPick, monthOnly, PANEL, plural, PRIMARY, QUIET, shortDay, toCents, type Tools } from './look';

/** Months between charges, for the cadences where a monthly share helps. */
const EVERY: Partial<Record<Cadence, number>> = { quarterly: 3, yearly: 12 };
const CADENCES = Object.keys(CAD) as Cadence[];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const API = '/api/budget/bills';
const amountText = (b: Bill) => `${b.variable ? 'about ' : ''}${b.amountCents < 0 ? '' : '+'}${money(Math.abs(b.amountCents))}`;

type Draft = { key: string | null; label: string; amount: string; out: boolean; cadence: Cadence; nextDate: string; cat: string };
type Act = (text: string, method: string, body: unknown, undo?: { method: string; body?: unknown; key?: string }) => Promise<string | null>;

function BillForm({ start, was, cats, act, onClose }: { start: Draft; was?: Bill; cats: CategoryRow[]; act: Act; onClose: () => void }) {
  const [d, setD] = useState(start);
  const [year, setYear] = useState(() => Array.from({ length: 12 }, (_, i) => was?.typedMonths?.[i] ? (was.typedMonths[i]! / 100).toFixed(2) : ''));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    const cents = toCents(d.amount);
    if (!cents) return setErr('Enter an amount above zero, like 12.50.');
    const amountCents = d.out ? -cents : cents;
    const categoryId = Number(d.cat) || null;
    const months = year.map(toCents);
    if (months.some(c => c === undefined || c === 0)) return setErr('Check the amounts by month. Leave a month empty if you do not know it.');
    const sent = { months: EVERY[d.cadence] || d.cadence === 'monthly' ? months : null };
    setBusy(true);
    // A date sent for a detected bill pins it (rolled forward, shown active), so send only what changed.
    const e = was
      ? await act(`Saved ${d.label}.`, 'PATCH', { key: was.key, action: 'confirm', ...sent, ...(amountCents !== was.amountCents && { amountCents }), ...(d.label !== was.label && { label: d.label }), ...(d.cadence !== was.cadence && { cadence: d.cadence }), ...(d.nextDate !== was.nextDate && { nextDate: d.nextDate }), ...(d.cat !== start.cat && { categoryId }) }, was.status === 'suggested' ? { method: 'PATCH', body: { key: was.key, action: 'restore' } } : undefined)
      : await act(`Added ${d.label}.`, 'POST', { label: d.label, amountCents, cadence: d.cadence, nextDate: d.nextDate, categoryId, ...sent });
    setBusy(false);
    if (e) setErr(e); else onClose();
  }
  const field = 'block text-sm text-gray-300', input = 'input mt-1 min-h-11';
  return (
    <form className={`space-y-4 ${PANEL}`} onSubmit={e => { e.preventDefault(); save(); }}>
      <h3 className="text-base font-medium text-white">{was ? `Change ${nice(was.label)}` : 'Add a bill or pay'}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={field}>Name<input autoFocus required maxLength={60} value={d.label} onChange={e => setD({ ...d, label: e.target.value })} className={input} /></label>
        <label className={field}>Amount in dollars<input required inputMode="decimal" value={d.amount} onChange={e => setD({ ...d, amount: e.target.value })} className={input} /></label>
        <label className={field}>Money<select value={d.out ? 'out' : 'in'} onChange={e => setD({ ...d, out: e.target.value === 'out', cat: '' })} className={input}><option value="out">Goes out</option><option value="in">Comes in</option></select></label>
        <label className={field}>How often<select value={d.cadence} onChange={e => setD({ ...d, cadence: e.target.value as Cadence })} className={input}>{CADENCES.map(c => <option key={c} value={c}>{CAD[c]}</option>)}</select></label>
        <label className={field}>Next date<input type="date" required value={d.nextDate} onChange={e => setD({ ...d, nextDate: e.target.value })} className={input} /></label>
        <label className={field}>Category<select value={d.cat} onChange={e => setD({ ...d, cat: e.target.value })} className={input}><option value="">{was?.count ? 'Same as its charges' : 'No category'}</option><CategoryOptions cats={usable(cats, d.out)} /></select></label>
      </div>
      {(d.cadence === 'monthly' || EVERY[d.cadence]) && (
        <details open={!!was?.variable || !!was?.typedMonths}>
          <summary className={`min-h-11 cursor-pointer py-2 text-sm text-gray-300 ${FOCUS}`}>Amounts by month, for power, water and gas</summary>
          <p className="pb-2 text-sm text-gray-400">Copy them from your last 12 bills. Your own charges replace these once they are a year old.</p>
          <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
            {year.map((v, i) => <label key={i} className={field}>{MONTHS[i]}<input inputMode="decimal" value={v} onChange={e => setYear(year.map((x, n) => n === i ? e.target.value : x))} className={input} /></label>)}
          </div>
        </details>
      )}
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
      <div className="flex gap-3"><button disabled={busy} className={PRIMARY}>Save</button><button type="button" onClick={onClose} className={QUIET}>Cancel</button></div>
    </form>
  );
}

const TICK = <svg aria-hidden viewBox="0 0 24 24" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"><path d="m5 12 5 5L20 7" /></svg>;

function Calendar({ bills, today }: { bills: Bill[]; today: string }) {
  const start = monthOf(today);
  const [month, setMonth] = useState(start);
  const [day, setDay] = useState('');
  let end = start;
  for (let i = 0; i < 5; i++) end = nextMonth(end);
  const map = billsByDay(bills, month, today);
  const still = [...map.values()].flat().filter(x => !x.paid).map(x => x.bill.amountCents);
  const out = -still.filter(c => c < 0).reduce((s, c) => s + c, 0), inn = still.filter(c => c > 0).reduce((s, c) => s + c, 0);
  const lead = new Date(`${month}-01T12:00:00Z`).getUTCDay(), tail = (7 - (lead + daysInMonth(month)) % 7) % 7;
  const open = map.get(day);
  return (
    <section aria-label="Bills calendar" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-base text-white">{out > 0 || inn > 0 ? <>{dollars(out)} still due{month === start ? ' this month' : ''}{inn > 0 && `, ${dollars(inn)} coming in`}</> : `Nothing more due in ${monthOnly(month)}`}</p>
        <MonthPick month={month} months={monthsBetween(start, end)} onPick={m => { setMonth(m); setDay(''); }} />
      </div>
      <div className="grid grid-cols-7 gap-px overflow-hidden rounded-xl border border-gray-800 bg-gray-800">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => <span key={d} aria-hidden className="bg-gray-950 py-1.5 text-center text-xs text-gray-400">{d}</span>)}
        {lead > 0 && <span className="bg-gray-950" style={{ gridColumn: `span ${lead}` }} />}
        {Array.from({ length: daysInMonth(month) }, (_, i) => {
          const d = `${month}-${String(i + 1).padStart(2, '0')}`, list = map.get(d) ?? [];
          const num = <span className={`grid size-6 place-items-center rounded-full text-xs tabular-nums ${d === today ? 'bg-blue-600 font-medium text-white' : d < today ? 'text-gray-500' : 'text-gray-300'}`}>{i + 1}</span>;
          if (!list.length) return <span key={d} className="min-h-14 bg-gray-950 p-1 sm:min-h-20">{num}</span>;
          return (
            <button key={d} aria-pressed={day === d} onClick={() => setDay(day === d ? '' : d)} aria-label={`${shortDay(d, today)}: ${list.map(x => `${nice(x.bill.label)} ${amountText(x.bill)}${x.paid ? ', paid' : ''}`).join('; ')}`}
              className={`flex min-h-14 min-w-0 flex-col items-start gap-1 p-1 text-left hover:bg-gray-800 sm:min-h-20 ${day === d ? 'bg-gray-800' : 'bg-gray-900'} ${FOCUS} -outline-offset-2`}>
              {num}
              <span aria-hidden className="flex w-full flex-wrap gap-1 px-1 sm:hidden">{list.slice(0, 4).map((x, n) => <span key={n} className={`size-2 rounded-full ${x.paid ? 'bg-gray-500' : x.bill.amountCents > 0 ? 'bg-emerald-400' : 'bg-blue-400'}`} />)}</span>
              {list.slice(0, 2).map((x, n) => (
                <span key={n} aria-hidden className={`hidden w-full items-center gap-1 rounded px-1 text-xs leading-5 sm:flex ${x.paid ? 'text-gray-400' : x.bill.amountCents > 0 ? 'bg-emerald-950 text-emerald-300' : 'bg-blue-950 text-blue-200'}`}>{x.paid && TICK}<span className="truncate">{nice(x.bill.label)}</span></span>
              ))}
              {list.length > 2 && <span aria-hidden className="hidden px-1 text-xs text-gray-400 sm:block">{list.length - 2} more</span>}
            </button>
          );
        })}
        {tail > 0 && <span className="bg-gray-950" style={{ gridColumn: `span ${tail}` }} />}
      </div>
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-400">
        {[['bg-gray-500', 'Paid'], ['bg-blue-400', 'Still due'], ['bg-emerald-400', 'Money coming in']].map(([c, text]) => <span key={text} className="inline-flex items-center gap-1.5"><span aria-hidden className={`size-2 rounded-full ${c}`} />{text}</span>)}
      </p>
      {open && (
        <ul aria-live="polite" className={PANEL}>
          <li className="pb-1 text-sm text-gray-400">{shortDay(day, today)}</li>
          {open.map((x, n) => <li key={n} className="flex justify-between gap-4 py-1 text-base text-white"><span className="min-w-0 truncate">{nice(x.bill.label)}{x.paid && <span className="text-sm text-gray-400"> paid</span>}</span><span className="tabular-nums">{amountText(x.bill)}</span></li>)}
        </ul>
      )}
      <p className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-gray-400">
        <span className="flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full bg-blue-400" />Going out</span>
        <span className="flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full bg-emerald-400" />Coming in</span>
        <span className="flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full bg-gray-500" />Already charged</span>
      </p>
    </section>
  );
}

export default function BillsView({ today, tick, bump, tools }: ViewProps & { tools: Tools }) {
  const [data, setData] = useState<BillsPayload | null>(null);
  const [dismissed, setDismissed] = useState<Bill[] | null>(null);
  const [form, setForm] = useState('');            // a bill key, 'new', or closed
  const [every, setEvery] = useState(false);
  const [err, setErr] = useState<{ at: string; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    api<BillsPayload>(API).then(r => { if (!live) return; if (r.ok) { setData(r.data); setErr(null); } else setErr({ at: 'top', text: r.data.error ?? 'Could not load bills.' }); });
    return () => { live = false; };
  }, [tick]);

  const act: Act = async (text, method, body, undo) => {
    const r = await api(API, method, body);
    if (!r.ok) return r.data.error ?? 'That did not work. Try again.';
    setDismissed(null);
    if (undo) tools.done(text, async () => { const u = await api(undo.key ? `${API}?key=${encodeURIComponent(undo.key)}` : API, undo.method, undo.body); return u.ok ? null : u.data.error ?? 'Could not undo. Try again.'; });
    else bump();
    return null;
  };
  async function decide(b: Bill, action: 'confirm' | 'dismiss' | 'restore') {
    const name = nice(b.label);
    const e = await act(action === 'confirm' ? `${name} is on your bills.` : action === 'dismiss' ? `${name} is not a bill.` : `${name} is back to a question.`, 'PATCH', { key: b.key, action },
      { method: 'PATCH', body: { key: b.key, action: action === 'restore' ? 'dismiss' : action === 'dismiss' && b.status === 'confirmed' ? 'confirm' : 'restore' } });
    setErr(e ? { at: b.key, text: e } : null);
  }
  async function remove(b: Bill) {
    const r = await api(`${API}?key=${encodeURIComponent(b.key)}`, 'DELETE');
    if (!r.ok) return setErr({ at: b.key, text: r.data.error ?? 'Could not delete. Try again.' });
    setForm('');
    tools.done(`Deleted ${nice(b.label)}.`, async () => { const u = await api(API, 'POST', { label: b.label, amountCents: b.amountCents, cadence: b.cadence, nextDate: b.nextDate, categoryId: b.categoryId }); return u.ok ? null : u.data.error ?? 'Could not undo. Try again.'; });
  }
  async function showDismissed() {
    const r = await api<BillsPayload>(`${API}?dismissed=1`);
    if (!r.ok) return setErr({ at: 'dismissed', text: r.data.error ?? 'Could not load them. Try again.' });
    const live = new Set(data?.bills.map(b => b.key));
    setDismissed(r.data.bills.filter(b => !live.has(b.key)));
  }
  const problem = (at: string) => err?.at === at && <p role="alert" className="text-sm text-red-400">{err.text}</p>;

  if (!data) return err ? <p role="alert" className="text-sm text-red-400">{err.text} <button onClick={bump} className={`min-h-11 ${LINK}`}>Try again</button></p> : <p className="text-sm text-gray-400">Loading...</p>;
  const sorted = [...data.bills].sort((a, b) => a.nextDate.localeCompare(b.nextDate));
  const asks = sorted.filter(b => b.status === 'suggested');
  const bills = sorted.filter(b => b.status !== 'suggested');
  const soon = addDays(today, 30);
  const groups: [string, Bill[]][] = [
    ['Price went up', bills.filter(b => b.priceChange && b.state !== 'missed')],
    ['Missed', bills.filter(b => b.state === 'missed')],
    ['Next 30 days', bills.filter(b => !b.priceChange && b.state === 'active' && b.nextDate <= soon)],
    ['Later', bills.filter(b => !b.priceChange && b.state === 'active' && b.nextDate > soon)],
  ];
  const draft = (b: Bill): Draft => ({ key: b.key, label: b.label, amount: (Math.abs(b.amountCents) / 100).toFixed(2), out: b.amountCents < 0, cadence: b.cadence, nextDate: b.nextDate, cat: String(b.categoryId ?? '') });
  const cat = (b: Bill) => tools.cats.find(c => c.id === b.categoryId) ?? null;
  const price = (b: Bill) => b.priceChange && <p className="text-sm text-amber-300">Was {money(Math.abs(b.priceChange.fromCents))}, now {money(Math.abs(b.priceChange.toCents))}</p>;

  const line = (b: Bill) => form === b.key ? <li key={b.key} className="py-2"><BillForm start={draft(b)} was={b} cats={tools.cats} act={act} onClose={() => setForm('')} /></li> : (
    <li key={b.key} className="py-2">
      <div className="flex items-center gap-3">
        {cat(b) && <CatIcon cat={cat(b)} />}
        <div className="min-w-0 flex-1">
          <p className="truncate text-base text-white">{nice(b.label)}</p>
          <p className="text-sm text-gray-400">{b.state === 'missed' ? `Was due ${shortDay(b.nextDate, today)}` : shortDay(b.nextDate, today)}, {CAD[b.cadence].toLowerCase()}{EVERY[b.cadence] ? `, about ${dollars(Math.abs(b.amountCents) / EVERY[b.cadence]!)} a month` : ''}</p>
          {price(b)}
          {b.months ? <p className="text-sm text-gray-400">{dollars(Math.min(...b.months.map(Math.abs)))} to {dollars(Math.max(...b.months.map(Math.abs)))} through the year</p>
            : b.variable && b.cadence === 'monthly' && <p className="text-sm text-gray-400">Goes up and down. Choose Change to add amounts by month.</p>}
        </div>
        <span className={`text-base tabular-nums ${b.amountCents > 0 ? 'text-emerald-300' : 'text-white'}`}>{amountText(b)}</span>
      </div>
      <div className="flex gap-5">
        <button onClick={() => setForm(b.key)} className={`min-h-11 sm:min-h-8 ${LINK}`}>Change</button>
        {b.status === 'confirmed' ? <button onClick={() => decide(b, 'dismiss')} className={`min-h-11 sm:min-h-8 ${LINK}`}>Not a bill</button> : <button onClick={() => remove(b)} className={`min-h-11 sm:min-h-8 ${LINK}`}>Delete</button>}
      </div>
      {problem(b.key)}
    </li>
  );

  return (
    <div className="space-y-8">
      {problem('top')}
      {asks.length > 0 && (
        <section aria-label="Questions">
          <h2 className="text-lg font-medium text-white">{asks.length === 1 ? 'Is this recurring?' : 'Are these recurring?'}</h2>
          <p className="text-sm text-gray-400">Found in your charges. Pay counts in the outlook only after you say yes.</p>
          <ul className="mt-2 divide-y divide-gray-800 border-y border-gray-800">
            {(every ? asks : asks.slice(0, 5)).map(b => form === b.key ? <li key={b.key} className="py-3"><BillForm start={draft(b)} was={b} cats={tools.cats} act={act} onClose={() => setForm('')} /></li> : (
              <li key={b.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
                <div className="min-w-44 flex-1">
                  <p className="truncate text-base text-white">{nice(b.label)} <span className={`tabular-nums ${b.amountCents > 0 ? 'text-emerald-300' : ''}`}>{amountText(b)}</span></p>
                  <p className="text-sm text-gray-400">{CAD[b.cadence]}, seen {plural(b.count, 'time')}, last on {shortDay(b.lastDate, today)}</p>
                  {price(b)}{problem(b.key)}
                </div>
                <div className="flex items-center gap-3">
                  <button aria-label={`Yes, ${nice(b.label)} is recurring`} onClick={() => decide(b, 'confirm')} className={PRIMARY}>Yes</button>
                  <button aria-label={`No, ${nice(b.label)} is not recurring`} onClick={() => decide(b, 'dismiss')} className={QUIET}>No</button>
                  <button onClick={() => setForm(b.key)} className={`min-h-11 ${LINK}`}>Change</button>
                </div>
              </li>
            ))}
          </ul>
          {asks.length > 5 && <button onClick={() => setEvery(!every)} className={`min-h-11 ${LINK}`}>{every ? 'Show fewer' : `Show all ${asks.length}`}</button>}
        </section>
      )}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-10">
        <Calendar bills={sorted} today={today} />
        <div className="min-w-0 space-y-5">
          <div className="flex min-h-11 items-center justify-between gap-3">
            <h2 className="text-lg font-medium text-white">Your bills</h2>
            {form !== 'new' && <button onClick={() => setForm('new')} className={QUIET}>Add a bill</button>}
          </div>
          {form === 'new' && <BillForm start={{ key: null, label: '', amount: '', out: true, cadence: 'monthly', nextDate: addDays(today, 7), cat: '' }} cats={tools.cats} act={act} onClose={() => setForm('')} />}
          {!data.bills.length && <p className="text-sm text-gray-300">No repeating bills found yet. They show up after three matching charges, or you can add one yourself.</p>}
          {data.bills.length > 0 && !bills.length && <p className="text-sm text-gray-300">None yet. Answer yes above, or add one yourself.</p>}
          {groups.filter(([, l]) => l.length).map(([title, l]) => (
            <section key={title}>
              <h3 className="border-b border-gray-800 pb-2 text-sm text-gray-400">{title}</h3>
              <ul className="divide-y divide-gray-900">{l.map(line)}</ul>
            </section>
          ))}
          <p className="text-sm text-gray-400">Found from {plural(data.monthsOfData, 'month')} of history. Add quarterly and yearly bills by hand, or open a charge in Transactions and set Repeats.</p>
          {data.dismissedCount > 0 && !dismissed && <button onClick={showDismissed} className={`min-h-11 ${LINK}`}>Show {data.dismissedCount} you said no to</button>}
          {problem('dismissed')}
          {dismissed && (
            <section>
              <h3 className="border-b border-gray-800 pb-2 text-sm text-gray-400">Not bills</h3>
              <ul className="divide-y divide-gray-900">{dismissed.map(b => <li key={b.key} className="flex items-center justify-between gap-3 py-1"><span className="min-w-0 truncate text-sm text-gray-300">{nice(b.label)}, {money(Math.abs(b.amountCents))}</span><button onClick={() => decide(b, 'restore')} className={`min-h-11 ${LINK}`}>Ask again</button></li>)}</ul>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
