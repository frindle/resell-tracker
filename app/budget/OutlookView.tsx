'use client';

import { useEffect, useState } from 'react';
import { api, money, nice } from '@/app/books/ui';
import { LineChart, Meter, SERIES } from '@/components/charts';
import type { BillsPayload, ForecastPayload, GoalRow, NetWorthPayload, ViewProps } from '@/lib/budget/types';
import { dollars, FOCUS, LINK, PANEL, plural, PRIMARY, QUIET, shortDay as dayText, toCents } from './look';

export default function OutlookView({ today, tick, bump }: ViewProps) {
  const shortDay = (d: string) => dayText(d, today);
  const [days, setDays] = useState<30 | 60>(30);
  const [fc, setFc] = useState<ForecastPayload | null>(null);
  const [nw, setNw] = useState<NetWorthPayload | null>(null);
  const [bills, setBills] = useState<BillsPayload['bills']>([]);
  const [adding, setAdding] = useState(false);
  const [goals, setGoals] = useState<GoalRow[] | null>(null);
  const [form, setForm] = useState({ name: '', target: '', manual: '', due: '', accountId: '' });
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    Promise.all([api<ForecastPayload>(`/api/budget/forecast?days=${days}`), api<NetWorthPayload>('/api/budget/networth'), api<{ goals: GoalRow[] }>('/api/budget/goals'), api<BillsPayload>('/api/budget/bills')]).then(([f, n, g, b]) => {
      if (!live) return;
      const bad = [f, n, g, b].find(r => !r.ok);
      if (bad) return setError(bad.data.error ?? 'Could not load the outlook. Try again in a moment.');
      setFc(f.data); setNw(n.data); setGoals(g.data.goals); setBills(b.data.bills); setError('');
    });
    return () => { live = false; };
  }, [days, tick]);

  const send = async (method: string, url: string, body?: unknown) => {
    const r = await api(url, method, body);
    if (!r.ok) { setError(r.data.error ?? 'That did not work, try again'); return false; }
    setError(''); bump();
    return true;
  };
  const addGoal = async () => {
    const target = toCents(form.target), manual = toCents(form.manual) ?? (form.manual.trim() ? undefined : 0);
    if (!form.name.trim() || !target || manual === undefined) return setError('Give the goal a name and a target above zero.');
    const ok = await send('POST', '/api/budget/goals', { name: form.name, targetCents: target, manualCents: manual, ...(form.due ? { dueDate: form.due } : {}), ...(form.accountId ? { bankAccountId: Number(form.accountId) } : {}) });
    if (ok) setAdding(false);
    if (ok) setForm({ name: '', target: '', manual: '', due: '', accountId: '' });
  };

  if (!fc || !nw || !goals) return <p className="text-sm text-gray-400">{error || 'Loading...'}</p>;

  // The forecast counts pay only once it is confirmed, so without any the line can only go down.
  const pay = bills.some(b => b.amountCents > 0 && b.status !== 'suggested');
  const maybePay = bills.filter(b => b.amountCents > 0 && b.status === 'suggested').length;
  const marks = [{ key: fc.lowest.date, text: 'Lowest' }, ...(pay && fc.firstBelowZero ? [{ key: fc.firstBelowZero, text: 'Below zero' }] : [])];
  const headline = !pay ? 'Your pay is not counted yet'
    : fc.firstBelowZero ? `Cash could run out on ${shortDay(fc.firstBelowZero)}`
    : `Your lowest point is ${dollars(fc.lowest.cents)} on ${shortDay(fc.lowest.date)}`;
  const toggle = (label: string, on: boolean, key: 'forecastVariable' | 'forecastCards') => (
    <label className="flex min-h-11 items-center gap-2 text-sm text-gray-300">
      <input type="checkbox" className="size-5 accent-blue-500" checked={on} onChange={e => send('PUT', '/api/budget/prefs', { [key]: e.target.checked })} />{label}
    </label>
  );

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-10">
      {error && <p role="alert" className="text-sm text-red-400 lg:col-span-2">{error}</p>}

      <section className="min-w-0 space-y-4">
        <h2 className="text-2xl font-semibold tracking-tight text-white">{headline}</h2>
        {!pay && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <p className="min-w-64 flex-1 text-base text-gray-300">Without it, this line only takes bills and spending off what you have now. {maybePay > 0 ? `${plural(maybePay, 'deposit')} ${maybePay === 1 ? 'looks' : 'look'} like pay.` : 'Add your pay as a bill that comes in.'}</p>
            <a href="#bills" className={`${PRIMARY} inline-flex items-center`}>{maybePay > 0 ? 'Confirm your pay' : 'Add your pay'}</a>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-5">
          <div role="group" aria-label="How far ahead" className="flex rounded-md border border-gray-700 p-0.5">
            {([30, 60] as const).map(d => <button key={d} aria-pressed={days === d} onClick={() => setDays(d)} className={`min-h-10 rounded px-3 text-sm ${FOCUS} ${days === d ? 'bg-gray-700 text-white' : 'text-gray-300 hover:text-white'}`}>{d} days</button>)}
          </div>
          {toggle('Day-to-day spending', fc.variableIncluded, 'forecastVariable')}
          {toggle('Card balances', fc.cardsIncluded, 'forecastCards')}
        </div>
        <LineChart title={`Cash over the next ${days} days${pay ? '' : ', without pay'}`} color={SERIES.spending} format={money} marks={marks} points={fc.days.map(d => ({ key: d.date, label: shortDay(d.date), cents: d.balanceCents }))} />
        <p className="text-sm text-gray-300">Starting from {money(fc.startCents)} in bank accounts.{fc.cardsIncluded && fc.cardsOwedCents > 0 && ` Cards owe ${money(fc.cardsOwedCents)}${fc.cardsBusinessCents > 0 ? ` for your own charges (${money(fc.cardsBusinessCents)} for business is left out)` : ''}, taken on the first day.`}{fc.variableIncluded && fc.dailyVariableCents > 0 && ` Day-to-day spending is about ${money(fc.dailyVariableCents)} a day.`}</p>
        {fc.buyersOwedCents != null && fc.buyersOwedCents > 0 && <p className="text-sm text-gray-300">Also owed to you: {money(fc.buyersOwedCents)}, date unknown.</p>}
        {fc.billsDue.length > 0 && (
          <details>
            <summary className={`flex min-h-11 cursor-pointer items-center ${LINK}`}>{plural(fc.billsDue.length, 'bill')} counted in this line</summary>
            <ul className="divide-y divide-gray-800 text-sm">{fc.billsDue.map((b, i) => (
              <li key={`${b.key}${b.date}${i}`} className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] gap-3 py-2"><span className="text-gray-400">{shortDay(b.date)}</span><span className="truncate text-gray-100">{nice(b.label)}</span><span className={`tabular-nums ${b.amountCents < 0 ? 'text-gray-100' : 'text-emerald-300'}`}>{b.amountCents > 0 ? '+' : ''}{money(Math.abs(b.amountCents))}</span></li>
            ))}</ul>
          </details>
        )}
        {fc.notes.length > 0 && (
          <details>
            <summary className={`flex min-h-11 cursor-pointer items-center ${LINK}`}>What this line cannot know</summary>
            {fc.notes.map(n => <p key={n} className="pb-2 text-sm text-gray-400">{n}</p>)}
          </details>
        )}
      </section>

      <div className="min-w-0 space-y-8">
      <section className={`space-y-3 ${PANEL}`}>
        <h2 className="text-lg font-medium text-white">Net worth</h2>
        {nw.points.length > 0 && <p className="text-3xl font-semibold tabular-nums tracking-tight text-white">{money(nw.points[nw.points.length - 1].netCents)}</p>}
        <LineChart title="Day by day" color={SERIES.income} format={money} points={nw.points.map(p => ({ key: p.day, label: shortDay(p.day), cents: p.netCents }))} />
        {nw.suspectSignAccountIds.length > 0 && <p role="alert" className="rounded-md border border-amber-800 p-3 text-sm text-amber-400">A card shows money in the account, which usually means the bank reports what you owe as a positive number. If a sign is wrong, fix it in Setup.</p>}
        <ul className="divide-y divide-gray-800 text-sm">
          {nw.accounts.map(a => (
            <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0 truncate text-gray-300">{a.name}{a.hidden && ' (hidden)'}</span>
              <span className="flex items-center gap-3">
                {a.balanceCents == null ? <span className="text-gray-400">No balance yet</span> : <span className={`tabular-nums ${a.asset ? 'text-gray-100' : 'text-red-400'}`}>{money(a.balanceCents)}</span>}
              </span>
            </li>
          ))}
          {nw.loans.map(l => <li key={`loan${l.id}`} className="flex justify-between gap-2 py-2"><span className="min-w-0 truncate text-gray-300">{l.name}</span>{l.balanceCents == null ? <span className="text-gray-400">No balance yet</span> : <span className="tabular-nums text-red-400">-{money(l.balanceCents)}</span>}</li>)}
        </ul>
        {nw.accounts.length === 0 && nw.loans.length === 0 && <p className="text-sm text-gray-300">No balances yet. They appear after the first bank sync.</p>}
      </section>

      <section className="space-y-3">
        <div className="flex min-h-11 items-center justify-between gap-3"><h2 className="text-lg font-medium text-white">Goals</h2>{!adding && <button onClick={() => setAdding(true)} className={QUIET}>Add a goal</button>}</div>
        {goals.length === 0 && <p className="text-sm text-gray-300">No goals yet. A goal tracks saving toward an amount, by hand or from an account balance.</p>}
        <ul className="divide-y divide-gray-800">
          {goals.map(g => (
            <li key={g.id} className="space-y-2 py-3">
              <div className="flex items-baseline justify-between gap-3"><span className="min-w-0 truncate text-gray-100">{g.name}</span><span className="text-sm tabular-nums text-gray-300">{money(g.currentCents)} of {money(g.targetCents)}</span></div>
              <Meter pct={g.pct} tone="ok" label={`${g.name}: ${g.pct}% saved`} />
              <div className="flex items-center justify-between gap-3 text-sm text-gray-400">
                <span>{g.reached ? 'Reached' : g.neededPerMonthCents != null ? `${money(g.neededPerMonthCents)} a month to reach it by ${shortDay(g.dueDate!)}` : `${money(g.remainingCents)} to go`}</span>
                <button className={`min-h-11 ${LINK}`} onClick={() => confirm('Delete this goal?') && send('DELETE', `/api/budget/goals/${g.id}`)}>Delete</button>
              </div>
            </li>
          ))}
        </ul>
        {adding && <form className={`space-y-3 ${PANEL}`} onSubmit={e => { e.preventDefault(); addGoal(); }}>
          <h3 className="text-base font-medium text-white">Add a goal</h3>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1">
            <div><label className="label" htmlFor="goal-name">Name</label><input id="goal-name" className="input min-h-11" required maxLength={80} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></div>
            <div><label className="label" htmlFor="goal-target">Target in dollars</label><input id="goal-target" className="input min-h-11" required inputMode="decimal" value={form.target} onChange={e => setForm({ ...form, target: e.target.value })} /></div>
            <div><label className="label" htmlFor="goal-account">Track an account</label><select id="goal-account" className="input min-h-11" value={form.accountId} onChange={e => setForm({ ...form, accountId: e.target.value })}><option value="">No, I will enter it myself</option>{nw.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></div>
            <div><label className="label" htmlFor="goal-manual">Saved so far in dollars</label><input id="goal-manual" className="input min-h-11" inputMode="decimal" disabled={form.accountId !== ''} value={form.manual} onChange={e => setForm({ ...form, manual: e.target.value })} /></div>
            <div><label className="label" htmlFor="goal-due">Due date, if any</label><input id="goal-due" type="date" className="input min-h-11" value={form.due} onChange={e => setForm({ ...form, due: e.target.value })} /></div>
          </div>
          <div className="flex gap-3"><button type="submit" className={PRIMARY}>Save</button><button type="button" onClick={() => setAdding(false)} className={QUIET}>Cancel</button></div>
        </form>}
      </section>
      </div>
    </div>
  );
}
