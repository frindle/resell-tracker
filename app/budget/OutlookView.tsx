'use client';

import { useEffect, useState } from 'react';
import { api, money, nice } from '@/app/books/ui';
import { LineChart, Meter, SERIES } from '@/components/charts';
import type { ForecastPayload, GoalRow, NetWorthPayload, ViewProps } from '@/lib/budget/types';

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-blue-400';
const PRIMARY = `min-h-11 rounded-md bg-blue-600 px-3 text-sm text-white hover:bg-blue-500 ${FOCUS}`;
const QUIET = `min-h-11 rounded-md border border-gray-700 px-3 text-sm text-gray-200 hover:text-white ${FOCUS}`;
const toCents = (v: string) => Math.round(parseFloat(v) * 100);
const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.slice(0, 4) === String(new Date().getFullYear()) ? {} : { year: 'numeric' as const }), timeZone: 'UTC' });

export default function OutlookView({ tick, bump }: ViewProps) {
  const [days, setDays] = useState<30 | 60>(30);
  const [fc, setFc] = useState<ForecastPayload | null>(null);
  const [nw, setNw] = useState<NetWorthPayload | null>(null);
  const [goals, setGoals] = useState<GoalRow[] | null>(null);
  const [form, setForm] = useState({ name: '', target: '', manual: '', due: '', accountId: '' });
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    Promise.all([api<ForecastPayload>(`/api/budget/forecast?days=${days}`), api<NetWorthPayload>('/api/budget/networth'), api<{ goals: GoalRow[] }>('/api/budget/goals')]).then(([f, n, g]) => {
      if (!live) return;
      const bad = [f, n, g].find(r => !r.ok);
      if (bad) return setError(bad.data.error ?? 'Could not load the outlook. Try again in a moment.');
      setFc(f.data); setNw(n.data); setGoals(g.data.goals); setError('');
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
    const target = toCents(form.target), manual = form.manual ? toCents(form.manual) : 0;
    if (!form.name.trim() || !Number.isFinite(target) || target <= 0 || !Number.isFinite(manual) || manual < 0) return setError('Give the goal a name and a target above zero');
    const ok = await send('POST', '/api/budget/goals', { name: form.name, targetCents: target, manualCents: manual, ...(form.due ? { dueDate: form.due } : {}), ...(form.accountId ? { bankAccountId: Number(form.accountId) } : {}) });
    if (ok) setForm({ name: '', target: '', manual: '', due: '', accountId: '' });
  };

  if (!fc || !nw || !goals) return <p className="text-sm text-gray-400">{error || 'Loading...'}</p>;

  const marks = [{ key: fc.lowest.date, text: 'Lowest' }, ...(fc.firstBelowZero ? [{ key: fc.firstBelowZero, text: 'Below zero' }] : [])];
  const headline = fc.firstBelowZero
    ? `You could run out of money on ${shortDay(fc.firstBelowZero)}.`
    : `Lowest point is ${money(fc.lowest.cents)} on ${shortDay(fc.lowest.date)}.`;
  const toggle = (label: string, on: boolean, key: 'forecastVariable' | 'forecastCards') => (
    <label className="flex min-h-11 items-center gap-2 text-sm text-gray-300">
      <input type="checkbox" className="size-4" checked={on} onChange={e => send('PUT', '/api/budget/prefs', { [key]: e.target.checked })} />{label}
    </label>
  );

  return (
    <div className="space-y-8">
      {error && <div role="alert" className="flex items-start justify-between gap-3 rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300"><span>{error}</span><button className="min-h-11 px-2 underline" onClick={() => setError('')}>Dismiss</button></div>}

      <section className="space-y-3">
        <h2 className="text-2xl font-semibold text-gray-100">{headline}</h2>
        <div className="flex flex-wrap items-center gap-x-4">
          {([30, 60] as const).map(d => <button key={d} aria-pressed={days === d} className={`min-h-11 rounded-md border px-3 text-sm ${FOCUS} ${days === d ? 'border-blue-500 bg-blue-950/40 text-white' : 'border-gray-700 text-gray-300 hover:text-white'}`} onClick={() => setDays(d)}>Next {d} days</button>)}
          {toggle('Include day-to-day spending', fc.variableIncluded, 'forecastVariable')}
          {toggle('Include card balances', fc.cardsIncluded, 'forecastCards')}
        </div>
        <LineChart title={`Cash over the next ${days} days`} color={SERIES.spending} format={money} marks={marks} points={fc.days.map(d => ({ key: d.date, label: shortDay(d.date), cents: d.balanceCents }))} />
        <p className="text-sm text-gray-300">Starting from {money(fc.startCents)} in bank accounts.{fc.cardsIncluded && fc.cardsOwedCents > 0 && ` Cards owe ${money(fc.cardsOwedCents)}, taken on the first day.`}{fc.variableIncluded && fc.dailyVariableCents > 0 && ` Day-to-day spending is about ${money(fc.dailyVariableCents)} a day.`}</p>
        {fc.buyersOwedCents != null && fc.buyersOwedCents > 0 && <p className="text-sm text-gray-300">Also owed to you: {money(fc.buyersOwedCents)}, date unknown.</p>}
        {fc.billsDue.length > 0 && (
          <ul className="divide-y divide-gray-800 text-sm">{fc.billsDue.map((b, i) => (
            <li key={`${b.key}${b.date}${i}`} className="flex justify-between gap-3 py-2"><span className="text-gray-300">{shortDay(b.date)}, {nice(b.label)}</span><span className={`tabular-nums ${b.amountCents < 0 ? 'text-gray-100' : 'text-green-400'}`}>{money(b.amountCents)}</span></li>
          ))}</ul>
        )}
        {fc.notes.map(n => <p key={n} className="text-xs text-gray-400">{n}</p>)}
      </section>

      <section className="space-y-3 border-t border-gray-800 pt-6">
        <h2 className="text-base text-gray-100">Net worth</h2>
        {nw.points.length > 0 && <p className="text-2xl font-semibold tabular-nums text-gray-100">{money(nw.points[nw.points.length - 1].netCents)}</p>}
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

      <section className="space-y-3 border-t border-gray-800 pt-6">
        <h2 className="text-base text-gray-100">Goals</h2>
        {goals.length === 0 && <p className="text-sm text-gray-300">No goals yet. Add one below.</p>}
        <ul className="divide-y divide-gray-800">
          {goals.map(g => (
            <li key={g.id} className="space-y-2 py-3">
              <div className="flex items-baseline justify-between gap-3"><span className="min-w-0 truncate text-gray-100">{g.name}</span><span className="text-sm tabular-nums text-gray-300">{money(g.currentCents)} of {money(g.targetCents)}</span></div>
              <Meter pct={g.pct} tone="ok" label={`${g.name}: ${g.pct}% saved`} />
              <div className="flex items-center justify-between gap-3 text-xs text-gray-400">
                <span>{g.reached ? 'Reached' : g.neededPerMonthCents != null ? `${money(g.neededPerMonthCents)} a month to reach it by ${shortDay(g.dueDate!)}` : `${money(g.remainingCents)} to go`}</span>
                <button className={QUIET} onClick={() => confirm('Delete this goal?') && send('DELETE', `/api/budget/goals/${g.id}`)}>Delete</button>
              </div>
            </li>
          ))}
        </ul>
        <form className="space-y-3 rounded-md border border-gray-800 p-4" onSubmit={e => { e.preventDefault(); addGoal(); }}>
          <h3 className="text-base text-gray-100">Add goal</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="goal-name">Name</label><input id="goal-name" className="input" required maxLength={80} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></div>
            <div><label className="label" htmlFor="goal-target">Target in dollars</label><input id="goal-target" className="input" required inputMode="decimal" value={form.target} onChange={e => setForm({ ...form, target: e.target.value })} /></div>
            <div><label className="label" htmlFor="goal-account">Track an account</label><select id="goal-account" className="input" value={form.accountId} onChange={e => setForm({ ...form, accountId: e.target.value })}><option value="">No, I will enter it myself</option>{nw.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></div>
            <div><label className="label" htmlFor="goal-manual">Saved so far in dollars</label><input id="goal-manual" className="input" inputMode="decimal" disabled={form.accountId !== ''} value={form.manual} onChange={e => setForm({ ...form, manual: e.target.value })} /></div>
            <div><label className="label" htmlFor="goal-due">Due date, if any</label><input id="goal-due" type="date" className="input" value={form.due} onChange={e => setForm({ ...form, due: e.target.value })} /></div>
          </div>
          <button type="submit" className={PRIMARY}>Add goal</button>
        </form>
      </section>
    </div>
  );
}
